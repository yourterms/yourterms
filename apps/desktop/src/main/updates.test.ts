import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import releaseKeys from "../../../../packages/protocol/src/release-key.json" with {
  type: "json",
};
import type { Updates } from "../preload/bridge.ts";
import { isRelease } from "./update-core.ts";
import {
  builtIn,
  CannotUpdate,
  createUpdater,
  reopenOnFailure,
  windows,
} from "./updates.ts";

// Folder removals a test can hold, as a slow disk delays them; each one's promise is kept, so a
// test can wait for them to end.
const removals = vi.hoisted(() => ({
  held: null as Promise<void> | null,
  pending: [] as Promise<void>[],
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const rm: typeof fs.rm = (...args) => {
    const done = (async () => {
      await removals.held;
      await fs.rm(...args);
    })();
    removals.pending.push(done.catch(() => {}));
    return done;
  };
  return { ...fs, rm };
});

// Throwaway release keys, made and used by OpenSSH's ssh-keygen as a release is signed: the
// automation's for Latest, the founder's for Stable, and a key of neither.
const keys = mkdtempSync(join(tmpdir(), "updates-keys-"));
afterAll(() => rmSync(keys, { recursive: true }));

function newKey(name: string): string {
  const file = join(keys, name);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file]);
  return readFileSync(`${file}.pub`, "utf8");
}

function sign(key: string, sums: string, namespace: string): string {
  const file = join(keys, "SHA256SUMS");
  writeFileSync(file, sums);
  rmSync(`${file}.sig`, { force: true });
  execFileSync("ssh-keygen", [
    "-q",
    "-Y",
    "sign",
    "-f",
    join(keys, key),
    "-n",
    namespace,
    file,
  ]);
  return readFileSync(`${file}.sig`, "utf8");
}

const latestKey = newKey("latest");
const stableKey = newKey("stable");
newKey("other");

const packageOf = (version: string) => `YourTerms-${version}-full.nupkg`;
const listOf = (version: string) => `YourTerms-${version}-x64-RELEASES`;

const sha256 = (bytes: string) =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * A release as GitHub's REST API lists it (the fields the updater reads), with its files: the
 * Windows update's package and its list of packages (Squirrel's `RELEASES`, under a name with the
 * version), and the list of SHA-256 sums the release skill publishes beside them, which lists
 * `listed`'s sum for the package, under the package's name in `listsVersion`. `latest` signs the list in `SHA256SUMS.sig` (`null` for no
 * such file), and `stable`, when set, signs it too, in the notes under `### Stable signature`, as
 * promotion adds it (docs/releasing.md#the-signed-list).
 */
function release(
  version: string,
  {
    prerelease = false,
    listed = `installer of ${version}`,
    latest = "latest" as string | null,
    stable = null as string | null,
    listsVersion = version,
    withInstaller = true,
  } = {},
) {
  const name = packageOf(version);
  const list = `list of ${version}`;
  const sums = [
    `${sha256(listed)}  ${packageOf(listsVersion)}\n`,
    `${sha256(list)}  ${listOf(listsVersion)}\n`,
  ].join("");
  const files: Record<string, string> = {
    [listOf(version)]: list,
    [name]: `installer of ${version}`,
    SHA256SUMS: sums,
    ...(latest && { "SHA256SUMS.sig": sign(latest, sums, "yourterms-latest") }),
  };
  const notes = stable
    ? `What's new.\n\n### Stable signature\n\n\`\`\`\n${sign(stable, sums, "yourterms-stable")}\`\`\`\n`
    : "What's new.";
  const base = `https://github.com/yourterms/yourterms/releases/download/v${version}`;
  return {
    json: {
      tag_name: `v${version}`,
      draft: false,
      prerelease,
      body: notes,
      // Without its package, the release still lists the package's sum.
      assets: Object.keys(files)
        .filter((file) => withInstaller || file !== name)
        .map((file) => ({
          name: file,
          browser_download_url: `${base}/${file}`,
          size: Buffer.byteLength(files[file] as string),
        })),
    },
    files: new Map(Object.entries(files).map(([f, b]) => [`${base}/${f}`, b])),
  };
}

type Release = ReturnType<typeof release>;

/**
 * GitHub for the updater: `releases`, newest first as the API lists them, and `latest`, the one it
 * marks latest, both changeable as new releases come. By name (`latest` and `list` for the two
 * release lists, else a file's name), `broken` makes a request answer 503 or (`cut`) break off
 * after its first bytes, as a dropped connection does; `held` makes it wait until the test lets
 * it go; and `beforeEnd` runs as a file's last bytes are sent. `downloads` names each file sent.
 */
function gitHub(releases: Release[], latest: Release | null) {
  const api = "https://api.github.com/repos/yourterms/yourterms/releases";
  const lists: Record<string, "latest" | "list"> = {
    [`${api}/latest`]: "latest",
    [`${api}?per_page=30`]: "list",
  };
  const github = {
    releases,
    latest,
    broken: new Map<string, "503" | "cut" | "stall">(),
    held: new Map<string, Promise<void>>(),
    beforeEnd: new Map<string, () => void>(),
    downloads: [] as string[],
    /** Every request, lists by `latest` and `list`, files by name, in the order made. */
    requests: [] as string[],
    /** Holds requests for `name` until the returned function is called. */
    hold(name: string): () => void {
      let go = () => {};
      github.held.set(name, new Promise<void>((resolve) => (go = resolve)));
      return () => {
        github.held.delete(name);
        go();
      };
    },
    async fetch(url: string, init?: RequestInit): Promise<Response> {
      const name = lists[url] ?? url.slice(url.lastIndexOf("/") + 1);
      github.requests.push(name);
      await github.held.get(name);
      if (github.broken.get(name) === "503")
        return new Response("Unavailable", { status: 503 });
      if (name === "latest" || name === "list") return list(name);
      const file = github.releases
        .map((each) => each.files.get(url))
        .find(Boolean);
      if (file === undefined) return new Response("Not Found", { status: 404 });
      github.downloads.push(name);
      const mode = github.broken.get(name);
      return new Response(
        body(file, mode, github.beforeEnd.get(name), init?.signal),
      );
    },
  };
  function list(name: "latest" | "list"): Response {
    if (name === "list")
      return Response.json(github.releases.map((each) => each.json));
    return github.latest
      ? Response.json(github.latest.json)
      : new Response("Not Found", { status: 404 });
  }
  return github;
}

/**
 * A file's bytes as a stream: cut off after its first bytes, stalled after them until the request
 * is aborted, as a real response's body is, or whole, with `beforeEnd` run once the reader has
 * taken them and before the stream ends.
 */
function body(
  text: string,
  mode: "503" | "cut" | "stall" | undefined,
  beforeEnd = () => {},
  signal?: AbortSignal | null,
): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (mode === "cut") {
        controller.enqueue(bytes.slice(0, 5));
        controller.error(new Error("ECONNRESET"));
      } else if (mode === "stall") {
        if (sent)
          return new Promise((_, reject) =>
            signal?.addEventListener("abort", () => reject(signal.reason)),
          );
        sent = true;
        controller.enqueue(bytes.slice(0, 5));
      } else if (!sent) {
        sent = true;
        controller.enqueue(bytes);
      } else {
        beforeEnd();
        controller.close();
      }
    },
  });
}

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "updates-"));
  // The built-in keys are the throwaway ones, as release-key.json holds the real ones.
  const keys = releaseKeys as { latest: string[]; stable: string[] };
  keys.latest = [latestKey];
  keys.stable = [stableKey];
});
afterEach(() => {
  removals.held = null;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  chmodTree(home, 0o700);
  rmSync(home, { recursive: true, force: true });
});

function chmodTree(folder: string, mode: number): void {
  if (!existsSync(folder)) return;
  chmodSync(folder, mode);
  for (const each of readdirSync(folder, { withFileTypes: true }))
    if (each.isDirectory()) chmodTree(join(folder, each.name), mode);
}

const choose = (settings: object) =>
  writeFileSync(join(home, "updates.json"), JSON.stringify(settings));

/** Fakes the clock the updater times its checks and looks by. */
const fakeTime = () =>
  vi.useFakeTimers({
    toFake: [
      "setInterval",
      "clearInterval",
      "setTimeout",
      "clearTimeout",
      "Date",
    ],
  });

/** Lets every reaction already queued run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Electron's `autoUpdater` as `builtIn` drives it: one object whose calls answer with events.
 * `starts` says how each `checkForUpdates` ends: ready, failing, not answering until the test says
 * (`hangs`, `waits`), or with nothing to install (`none`); `quitAndInstall` answers its first
 * `refuses` calls with an error, and `restarts` records each one it takes.
 */
class FakeAutoUpdater extends EventEmitter {
  url = "";
  checks = 0;
  onFeed = (_url: string) => {};
  starts: string[];
  refuses: number;
  restarts: string[];
  constructor(starts: string[], refuses: number, restarts: string[]) {
    super();
    this.starts = starts;
    this.refuses = refuses;
    this.restarts = restarts;
  }
  setFeedURL({ url }: { url: string }) {
    this.url = url;
  }
  checkForUpdates() {
    this.checks++;
    this.onFeed(this.url);
    const start = this.starts.shift() ?? "starts";
    const end = {
      starts: "update-downloaded",
      fails: "error",
      none: "update-not-available",
    }[start];
    if (end)
      setImmediate(() =>
        this.emit(
          end,
          ...(end === "error" ? [new Error("Command failed: 1")] : []),
        ),
      );
  }
  /** How many restarts are refused on the next turn, as on a Mac whose installer cannot save the request. */
  late = 0;
  quitAndInstall() {
    if (this.late-- > 0)
      setImmediate(() =>
        this.emit("error", new Error("could not save the relaunch request")),
      );
    else if (this.refuses-- > 0)
      this.emit(
        "error",
        new Error("No update available, can't quit and install"),
      );
    else this.restarts.push("restart");
  }
}

/**
 * An updater on GitHub `github`, with a stand-in for Electron's built-in updater on the Windows
 * platform. `installed` records the package of each feed the built-in updater was handed, the moment
 * it was, and checks the feed holds the checked files alone; `starts` says how each hand-over goes:
 * ready at once, failing, hanging until `failLaunch`, or waiting until `takeOver`. `restarts` records
 * each restart, which `refuses` makes the built-in updater refuse.
 */
function startUpdater(
  github: ReturnType<typeof gitHub>,
  {
    version = "2027.1.1",
    idle = { seconds: 0 },
    folder = join(home, "Updates"),
    settingsFile = join(home, "updates.json"),
    starts = [] as ("starts" | "fails" | "hangs" | "waits" | "none")[],
    refuses = 0,
    onChange = (_: Updates) => {},
  } = {},
) {
  const installed: string[] = [];
  /** The versions the profile held unresolved at each hand-over. */
  const recorded: unknown[] = [];
  const told: Updates[] = [];
  const restarts: string[] = [];
  const native = new FakeAutoUpdater(starts, refuses, restarts);
  // What the built-in updater was handed, the moment it was: the checked files alone.
  native.onFeed = (url) => {
    const feed = readdirSync(url).sort();
    const pkg = feed.find((name) => name.endsWith(".nupkg")) ?? "";
    expect(feed).toEqual(["RELEASES", pkg]);
    installed.push(readFileSync(join(url, pkg), "utf8"));
    recorded.push(JSON.parse(readFileSync(settingsFile, "utf8")).unresolved);
  };
  const updater = createUpdater({
    version,
    unsupported: null,
    settingsFile,
    folder,
    releases: "https://api.github.com/repos/yourterms/yourterms/releases",
    fetch: github.fetch,
    idleSeconds: () => idle.seconds,
    platform: windows,
    builtIn: builtIn(native),
    onChange: (updates) => {
      told.push(updates);
      onChange(updates);
    },
  });
  // The app starts its updater as soon as it makes it (main.ts).
  updater.start();
  /** Where the update stands, without the action's id, which only the window sends back. */
  const status = () => {
    // Without the action's id, which only the window sends back, and whether a ready one installs
    // when the member is away, which tests that need it read from `updater.state()`.
    const {
      action: _,
      installsWhenAway: __,
      ...shown
    } = { action: 0, installsWhenAway: false, ...updater.state().status };
    return shown;
  };
  /** The member's click on the action the window shows, given for `version`. */
  const consent = (version: string) => {
    const shown = updater.state().status;
    updater.install(version, "action" in shown ? shown.action : 0);
  };
  // Done when no check or download is on its way, so a status is the outcome, not the start.
  const settled = async () => {
    await expect
      .poll(() => {
        const { checking, status } = updater.state();
        return !checking && status.state !== "downloading";
      })
      .toBe(true);
    return status();
  };
  return {
    updater,
    installed,
    status,
    settled,
    told,
    consent,
    /** Ends the operation that hangs with an error, as a built-in updater that fails late. */
    failLaunch: () => native.emit("error", new Error("Command failed: 1")),
    /** Ends the operation that waits: its update is ready. */
    takeOver: () => native.emit("update-downloaded"),
    native,
    restarts,
    recorded,
  };
}

/**
 * The files under the download folder, by name, in every offer's folder, without `ready.json`,
 * which only names the folder of the last download that ended ready, and the feeds handed to the
 * built-in updater.
 */
function downloaded(): string[] {
  const folder = join(home, "Updates");
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(
      (each) =>
        each.isFile() &&
        each.name !== "ready.json" &&
        !each.parentPath.includes("feed-"),
    )
    .map((each) => each.name)
    .sort();
}

// The release GitHub marks latest, promoted with the founder's signature, and a newer pre-release
// that only the automation signed.
const stable = release("2027.1.2", { stable: "stable" });
const pre = release("2027.2.1", { prerelease: true });
/** The files a download of `version` leaves, by name. */
const filesOf = (version: string) => [packageOf(version), listOf(version)];

// Stable takes only the release GitHub marks latest, Latest every release; neither goes back to an
// older version, as after switching from Latest to Stable.
test.each([
  {
    on: "a Stable app",
    channel: "stable",
    version: "2027.1.1",
    expected: { state: "ready", version: "2027.1.2" },
  },
  {
    on: "a Latest app",
    channel: "latest",
    version: "2027.1.1",
    expected: { state: "ready", version: "2027.2.1" },
  },
  {
    on: "a Stable app on the release marked latest",
    channel: "stable",
    version: "2027.1.2",
    expected: { state: "current" },
  },
  {
    on: "an app switched from Latest to Stable",
    channel: "stable",
    version: "2027.2.1",
    expected: { state: "current" },
  },
] as const)(
  "$on gets $expected.state $expected.version",
  async ({ channel, version, expected }) => {
    choose({ channel, automatic: false });
    const { updater, settled } = startUpdater(gitHub([pre, stable], stable), {
      version,
    });
    updater.check();
    expect(await settled()).toEqual(expected);
  },
);

test("Latest compares versions as numbers, so October's release is newer than September's", async () => {
  choose({ channel: "latest" });
  const github = gitHub(
    [release("2027.9.3"), release("2027.10.1"), release("2027.9.12")],
    null,
  );
  const { updater, settled } = startUpdater(github);
  updater.check();
  expect(await settled()).toEqual({ state: "ready", version: "2027.10.1" });
});

// Each channel takes only what its keys signed (docs/releasing.md#the-signed-list): Stable a
// stable key's signature in the release's notes, Latest that or a latest key's in SHA256SUMS.sig,
// for the installer its list names in the release's version. What a channel refuses is not
// offered, and no older release takes its place, though the app is older than both.
test.each([
  {
    on: "Stable",
    signed: "only by a latest key",
    channel: "stable",
    signs: { latest: "latest" },
    offered: false,
  },
  {
    on: "Stable",
    signed: "with a stable signature in its notes",
    channel: "stable",
    signs: { latest: "latest", stable: "stable" },
    offered: true,
  },
  {
    on: "Latest",
    signed: "only by a latest key",
    channel: "latest",
    signs: { latest: "latest" },
    offered: true,
  },
  {
    on: "Latest",
    signed: "only with a stable signature in its notes",
    channel: "latest",
    signs: { latest: null, stable: "stable" },
    offered: true,
  },
  {
    on: "Latest",
    signed: "by a key of neither channel",
    channel: "latest",
    signs: { latest: "other", stable: "other" },
    offered: false,
  },
  {
    on: "Latest",
    signed:
      "by a latest key, with a list that names another version's installer",
    channel: "latest",
    signs: { latest: "latest", listsVersion: "2027.1.2" },
    offered: false,
  },
] as const)(
  "on $on, a release signed $signed is offered: $offered",
  async ({ channel, signs, offered }) => {
    choose({ channel });
    const newer = release("2027.3.1", signs);
    const github = gitHub([newer, stable], newer);
    // Older than both, so a release refused is not replaced by the older signed one.
    const { updater, settled } = startUpdater(github, { version: "2027.1.1" });
    updater.check();
    expect(await settled()).toEqual(
      offered ? { state: "ready", version: "2027.3.1" } : { state: "current" },
    );
  },
);

// Latest checks every 15 minutes, Stable every 4 hours, each counted from the last check whatever
// started it, as a wake from sleep or a click does: a check never follows another a moment later.
test.each([
  { channel: "latest", every: 15 * 60 * 1000 },
  { channel: "stable", every: 4 * 60 * 60 * 1000 },
] as const)(
  "on $channel, the next scheduled check comes a full interval after the last one, also one a wake started",
  async ({ channel, every }) => {
    fakeTime();
    choose({ channel });
    const github = gitHub([pre, stable], stable);
    const { updater, settled } = startUpdater(github, { version: "2027.2.1" });
    const checks = () =>
      github.requests.filter((name) => name === "latest" || name === "list")
        .length;
    await settled();
    vi.advanceTimersByTime(every - 1000);
    updater.check();
    await settled();
    expect(checks()).toBe(2);
    vi.advanceTimersByTime(every - 1000);
    await settled();
    expect(checks()).toBe(2);
    vi.advanceTimersByTime(1000);
    await settled();
    expect(checks()).toBe(3);
  },
);

test("switching channel just before the old pace's next check times the next check from the switch", async () => {
  fakeTime();
  const github = gitHub([pre, stable], stable);
  const { updater, settled } = startUpdater(github, { version: "2027.2.1" });
  const checks = () =>
    github.requests.filter((name) => name === "latest" || name === "list")
      .length;
  await settled();
  vi.advanceTimersByTime(4 * 60 * 60 * 1000 - 1000);
  updater.setChannel("latest");
  await settled();
  expect(checks()).toBe(2);
  vi.advanceTimersByTime(15 * 60 * 1000 - 1000);
  await settled();
  expect(checks()).toBe(2);
  vi.advanceTimersByTime(1000);
  await settled();
  expect(checks()).toBe(3);
});

// A second check started while one is on its way, as a wake during a check, does not start, so
// its answer, such as a failure, cannot replace the first check's.
test("a check started while another is on its way does not start, and the first one's answer stands", async () => {
  choose({ channel: "latest" });
  const github = gitHub([pre, stable], stable);
  const { updater, settled } = startUpdater(github);
  const letGo = github.hold("list");
  updater.check();
  await expect.poll(() => github.requests).toEqual(["list"]);
  github.broken.set("list", "503");
  updater.check();
  github.broken.delete("list");
  letGo();
  expect(await settled()).toEqual({ state: "ready", version: "2027.2.1" });
  expect(github.requests.filter((name) => name === "list")).toEqual(["list"]);
});

// main.ts turns the updater on only for a release's version: a checkout says 0.0.0.
test.each([
  ["2027.1.3", true],
  ["2027.12.10", true],
  ["0.0.0", false],
  ["2027.13.1", false],
  ["2027.01.1", false],
])("%s is a release's version: %s", (version, expected) => {
  expect(isRelease(version)).toBe(expected);
});

test("a copy that does not update itself never reads the release list or touches the download folder", async () => {
  mkdirSync(join(home, "Updates"));
  writeFileSync(join(home, "Updates", "kept"), "");
  const fetch = vi.fn(gitHub([stable], stable).fetch);
  const updater = createUpdater({
    version: "0.0.0",
    unsupported: "copy",
    settingsFile: join(home, "updates.json"),
    folder: join(home, "Updates"),
    releases: "https://api.github.com/repos/yourterms/yourterms/releases",
    fetch,
    idleSeconds: () => 0,
    platform: windows,
    builtIn: { prepare: async () => {}, restart: () => new Promise(() => {}) },
    onChange: () => {},
  });
  updater.start();
  updater.check();
  expect(fetch).not.toHaveBeenCalled();
  expect(downloaded()).toEqual(["kept"]);
});

// The agent host is not asked: an app restart stops nothing it runs (shell.e2e.ts shows a reply
// streaming through one), so Restart to update restarts the app at once.
test("a new version downloads by itself, Automatic updates off, telling its progress, and installs only on Restart to update", async () => {
  fakeTime();
  const github = gitHub([stable], stable);
  const { installed, settled, told, consent, status } = startUpdater(github, {
    idle: { seconds: 60 * 60 },
  });
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
  // Each file in one chunk: the window hears the list's share of the bytes, then 100%, once each.
  expect(
    told.flatMap(({ status }) =>
      status.state === "downloading" ? [status.percent] : [],
    ),
  ).toEqual([null, 43, 100]);
  vi.advanceTimersByTime(60 * 60 * 1000);
  expect(installed).toEqual([]);

  consent("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
  expect(status()).toEqual({ state: "installing", version: "2027.1.2" });
  expect(github.requests).toEqual([
    "latest",
    "SHA256SUMS",
    listOf("2027.1.2"),
    packageOf("2027.1.2"),
  ]);
});

test("the download's progress is the whole percentage of the release's sizes of its files received, told once each", async () => {
  const own = release("2027.1.2", { stable: "stable" });
  const github = gitHub([own], own);
  // The release says each file is 4 times what comes, so the end is 25%.
  for (const asset of own.json.assets) asset.size *= 4;
  const percents: (number | null)[] = [];
  const { settled } = startUpdater(github, {
    onChange: ({ status }) => {
      if (status.state === "downloading") percents.push(status.percent);
    },
  });
  await settled();
  expect(percents).toEqual([null, 10, 25]);
});

test("automatic updates install without asking the member, once they have been away 10 minutes", async () => {
  fakeTime();
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 0 };
  const { installed, settled } = startUpdater(gitHub([stable], stable), {
    idle,
  });
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });

  idle.seconds = 10 * 60 - 1;
  vi.advanceTimersByTime(30_000);
  expect(installed).toEqual([]);
  idle.seconds = 10 * 60;
  vi.advanceTimersByTime(30_000);
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

// A restart loses the files attached to drafts, which only the window holds: an automatic update
// waits while a draft holds some, and Restart to update, the member's own choice, does not.
test("an automatic update holds while a draft has files attached, and installs once it has none", async () => {
  fakeTime();
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 0 };
  const { updater, installed, settled } = startUpdater(
    gitHub([stable], stable),
    { idle },
  );
  updater.setFilesHeld(true);
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });

  idle.seconds = 60 * 60;
  vi.advanceTimersByTime(30_000);
  expect(installed).toEqual([]);
  updater.setFilesHeld(false);
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

// The updater asks from what it knows of the files when the click comes, whatever the window
// showed; only the question's own Restart installs, and it ends once no files are held.
test("Restart to update while a draft has files attached asks first, and the question's Restart installs", async () => {
  const { updater, installed, settled, consent, status } = startUpdater(
    gitHub([stable], stable),
  );
  updater.setFilesHeld(true);
  await settled();
  consent("2027.1.2");
  expect(status()).toEqual({ state: "asking", version: "2027.1.2" });
  updater.setFilesHeld(false);
  expect(status()).toEqual({ state: "ready", version: "2027.1.2" });
  updater.setFilesHeld(true);
  consent("2027.1.2");
  await flush();
  expect(installed).toEqual([]);
  consent("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

test("Automatic updates turned off while a download is ready leave it to Restart to update", async () => {
  fakeTime();
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 0 };
  const { updater, installed, settled, consent } = startUpdater(
    gitHub([stable], stable),
    { idle },
  );
  expect(await settled()).toMatchObject({ state: "ready" });

  updater.setAutomatic(false);
  idle.seconds = 60 * 60;
  vi.advanceTimersByTime(30_000);
  expect(installed).toEqual([]);
  consent("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

// A ready download must not stop the checks: a newer release replaces it.
test("a newer release found while a download is ready replaces it", async () => {
  fakeTime();
  choose({ channel: "latest" });
  const github = gitHub([stable], stable);
  const { installed, settled, consent } = startUpdater(github);
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });

  github.releases = [pre, stable];
  vi.advanceTimersByTime(15 * 60 * 1000);
  expect(await settled()).toEqual({ state: "ready", version: "2027.2.1" });
  await expect.poll(downloaded).toEqual(filesOf("2027.2.1"));
  consent("2027.2.1");
  await expect.poll(() => installed).toEqual(["installer of 2027.2.1"]);
});

// A click is for the version the member saw: a download started for one offer never becomes
// ready for the next, and a click on a version no longer on offer does nothing.
test("a download of a release that a newer one replaced meanwhile installs nothing, and a click goes only to the version on offer", async () => {
  choose({ channel: "latest" });
  const github = gitHub([stable], stable);
  const letGo = github.hold(packageOf("2027.1.2"));
  const { updater, installed, settled, consent, status } = startUpdater(github);
  await expect
    .poll(status)
    .toEqual({ state: "downloading", version: "2027.1.2", percent: 43 });

  github.releases = [pre, stable];
  updater.check();
  letGo();
  expect(await settled()).toEqual({ state: "ready", version: "2027.2.1" });
  await expect.poll(downloaded).toEqual(filesOf("2027.2.1"));

  consent("2027.1.2");
  await flush();
  expect(installed).toEqual([]);
  consent("2027.2.1");
  await expect.poll(() => installed).toEqual(["installer of 2027.2.1"]);
});

// A ready download outlives a restart of the app, quit by the member or the computer, so the next
// start offers it again without downloading it twice; its SHA-256 is checked again first.
test.each([
  { kept: "as it was", downloads: 1 },
  { kept: "changed on disk", downloads: 2 },
])(
  "a ready download kept $kept is offered after a restart, downloaded $downloads time(s) in all",
  async ({ kept, downloads }) => {
    const github = gitHub([stable], stable);
    expect(await startUpdater(github).settled()).toMatchObject({
      state: "ready",
    });
    const [file] = readdirSync(join(home, "Updates"), {
      recursive: true,
    }).filter((each) => String(each).endsWith(".nupkg"));
    if (kept === "changed on disk")
      writeFileSync(join(home, "Updates", String(file)), "not the installer");
    const { settled, consent, installed } = startUpdater(github);
    expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
    expect(
      github.downloads.filter((each) => each === packageOf("2027.1.2")),
    ).toHaveLength(downloads);
    consent("2027.1.2");
    await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
  },
);

// A kept download is part of its release: a check that withdraws the release removes it, after a
// restart as within one start (rule 1).
test.each([
  { check: "refuses its signed list", unsigned: true, none: false },
  { check: "finds no newer release", unsigned: false, none: true },
])(
  "a ready download kept across a restart is removed once the first check $check",
  async ({ unsigned, none }) => {
    const github = gitHub([stable], stable);
    expect(await startUpdater(github).settled()).toMatchObject({
      state: "ready",
    });
    const refused = release("2027.1.2");
    if (unsigned) {
      github.releases = [refused];
      github.latest = refused;
    }
    if (none) {
      github.releases = [];
      github.latest = null;
    }
    expect(await startUpdater(github).settled()).toEqual({ state: "current" });
    await expect.poll(downloaded).toEqual([]);
  },
);

// A start finds the ready download where it noted it, so leftovers, however many and whatever
// their names, neither hide it nor cost it reads: they are removed unread.
test("a start keeps the ready download it noted, whatever else the folder holds, and a download of another version removes it", async () => {
  const github = gitHub([stable], stable);
  expect(await startUpdater(github).settled()).toMatchObject({
    state: "ready",
  });
  const folder = join(home, "Updates");
  // Leftovers whose names sort before the ready download's folder, partial and whole.
  for (const id of ["0", "1", "2", "3", "4"]) {
    mkdirSync(join(folder, id));
    writeFileSync(join(folder, id, `${packageOf("2027.1.2")}.part`), "");
  }
  mkdirSync(join(folder, "5"));
  writeFileSync(join(folder, "5", packageOf("2027.3.1")), "");
  // The installer cannot be downloaded again: only the kept one can make this start ready.
  github.broken.set(packageOf("2027.1.2"), "503");
  expect(await startUpdater(github).settled()).toEqual({
    state: "ready",
    version: "2027.1.2",
  });
  expect(downloaded()).toEqual(filesOf("2027.1.2"));
  expect(
    github.downloads.filter((each) => each === packageOf("2027.1.2")),
  ).toHaveLength(1);

  github.broken.delete(packageOf("2027.1.2"));
  github.releases = [pre, stable];
  github.latest = pre;
  choose({ channel: "latest" });
  await startUpdater(github).settled();
  await expect.poll(downloaded).toEqual(filesOf("2027.2.1"));
});

// Another channel withdraws the old one's offer, its kept download included, at the switch,
// whatever the network then does.
test("a switch of channel removes the old channel's kept download, also while the release lists cannot be read", async () => {
  const github = gitHub([stable], stable);
  expect(await startUpdater(github).settled()).toMatchObject({
    state: "ready",
  });
  github.broken.set("latest", "503");
  github.broken.set("list", "503");
  const { updater, settled } = startUpdater(github);
  await settled();
  expect(downloaded()).toEqual(filesOf("2027.1.2"));
  updater.setChannel("latest");
  await settled();
  await expect.poll(downloaded).toEqual([]);
});

// Once the installer is handed over, it waits for the app to quit and then installs:
// a check that finishes meanwhile must not replace the offer or remove its folder.
test("a check that finishes after the installer was handed over changes nothing, and the installer stays", async () => {
  choose({ channel: "latest" });
  const github = gitHub([stable], stable);
  const { updater, installed, settled, status, consent } = startUpdater(github);
  await settled();

  // A check that starts before Restart to update and ends after the handover.
  const letGo = github.hold("list");
  github.releases = [pre, stable];
  updater.check();
  await expect.poll(() => github.requests.at(-1)).toBe("list");
  consent("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
  letGo();
  await settled();
  expect(status()).toEqual({ state: "installing", version: "2027.1.2" });
  expect(downloaded()).toEqual(filesOf("2027.1.2"));
});

// From the moment a check learns of a newer release, the older offer never installs, whatever
// becomes of the newer one's signed list: neither one waiting, with Automatic updates, for the
// member to be away, nor one the member clicks after the check.
test.each([
  {
    channel: "stable",
    newer: "its list cannot be read",
    older: "waits for the member to be away",
  },
  {
    channel: "stable",
    newer: "it lacks the founder's signature",
    older: "is clicked after the check",
  },
  {
    channel: "latest",
    newer: "its list cannot be read",
    older: "is clicked after the check",
  },
  {
    channel: "latest",
    newer: "its signature is cut off",
    older: "waits for the member to be away",
  },
  {
    channel: "latest",
    newer: "a key of neither channel signed it",
    older: "waits for the member to be away",
  },
] as const)(
  "on $channel, once a check finds a newer release and $newer, the older offer installs nothing when it $older",
  async ({ channel, newer, older }) => {
    fakeTime();
    const waits = older === "waits for the member to be away";
    choose({ channel, automatic: waits });
    const idle = { seconds: 0 };
    const github = gitHub([stable], stable);
    const { updater, installed, settled, consent } = startUpdater(github, {
      idle,
    });
    expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });

    const signs =
      newer === "it lacks the founder's signature" ||
      newer === "a key of neither channel signed it"
        ? { latest: newer.startsWith("a key") ? "other" : "latest" }
        : { stable: "stable" };
    const next = release("2027.3.1", signs);
    github.releases = [next, stable];
    github.latest = next;
    if (newer === "its list cannot be read")
      github.broken.set("SHA256SUMS", "503");
    if (newer === "its signature is cut off")
      github.broken.set("SHA256SUMS.sig", "cut");
    vi.advanceTimersByTime(4 * 60 * 60 * 1000);
    await settled();
    if (!waits) consent("2027.1.2");
    idle.seconds = 10 * 60;
    vi.advanceTimersByTime(30_000);
    await flush();
    expect(installed).toEqual([]);
    expect(updater.state().status).not.toMatchObject({ version: "2027.1.2" });
    await expect.poll(downloaded).toEqual([]);
  },
);

// Notes can change after publishing: a Stable release whose founder's signature was removed stops
// Stable updates, also for a version already on offer or downloaded.
test("on Stable, a release whose founder's signature left its notes is withdrawn at the next check, its download removed", async () => {
  fakeTime();
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 0 };
  const github = gitHub([stable], stable);
  const { installed, settled, consent } = startUpdater(github, {
    idle,
  });
  expect(await settled()).toMatchObject({
    state: "ready",
    version: "2027.1.2",
  });

  const unsigned = release("2027.1.2");
  github.releases = [unsigned];
  github.latest = unsigned;
  vi.advanceTimersByTime(4 * 60 * 60 * 1000);
  expect(await settled()).toEqual({ state: "current" });
  await expect.poll(downloaded).toEqual([]);
  idle.seconds = 10 * 60;
  vi.advanceTimersByTime(30_000);
  consent("2027.1.2");
  await flush();
  expect(installed).toEqual([]);
});

// A failed download is discarded, and Try again repeats the check of the release before it
// downloads again: it gets only what that check offers.
test("Try again after a download that did not match checks the release again first, and downloads only what that check offers", async () => {
  const tampered = release("2027.1.2", {
    listed: "the installer that was signed",
    stable: "stable",
  });
  const github = gitHub([tampered], tampered);
  const { installed, settled, consent } = startUpdater(github);
  expect(await settled()).toMatchObject({ state: "failed", reason: "verify" });

  const next = release("2027.3.1", { stable: "stable" });
  github.releases = [next, tampered];
  github.latest = next;
  const before = github.requests.length;
  consent("2027.1.2");
  expect(await settled()).toEqual({ state: "ready", version: "2027.3.1" });
  expect(github.requests.slice(before)).toEqual([
    "latest",
    "SHA256SUMS",
    listOf("2027.3.1"),
    packageOf("2027.3.1"),
  ]);
  await flush();
  expect(installed).toEqual([]);
});

// The older offer becomes eligible while the newer release's signed list is still on its way: it
// was withdrawn the moment the newer release was found, so it does not install meanwhile.
test.each(["stable", "latest"] as const)(
  "on %s, an older download that becomes eligible while a newer release's list is on its way installs nothing",
  async (channel) => {
    fakeTime();
    choose({ channel, automatic: true });
    const idle = { seconds: 10 * 60 };
    const github = gitHub([stable], stable);
    const { updater, installed, settled } = startUpdater(github, { idle });
    updater.setFilesHeld(true);
    expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });

    const next = release("2027.3.1", { stable: "stable" });
    github.releases = [next, stable];
    github.latest = next;
    const letGo = github.hold("SHA256SUMS");
    updater.check();
    await expect.poll(() => github.held.size).toBe(1);
    await expect.poll(() => github.requests.at(-1)).toBe("SHA256SUMS");
    updater.setFilesHeld(false);
    expect(installed).toEqual([]);
    letGo();
    expect(await settled()).toMatchObject({ version: "2027.3.1" });
    expect(installed).not.toContain("installer of 2027.1.2");
  },
);

// The installer is handed over while a check of the same version is still reading its list: the
// check, failing or not, leaves the offer and the installer as they are.
test("a same-version check whose list fails after the installer was handed over changes nothing", async () => {
  fakeTime();
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 10 * 60 };
  const github = gitHub([stable], stable);
  const { updater, installed, settled, status } = startUpdater(github, {
    idle,
  });
  updater.setFilesHeld(true);
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });

  const letGo = github.hold("SHA256SUMS");
  updater.check();
  await expect.poll(() => github.requests.at(-1)).toBe("SHA256SUMS");
  updater.setFilesHeld(false);
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
  github.broken.set("SHA256SUMS", "503");
  letGo();
  await settled();
  expect(status()).toEqual({ state: "installing", version: "2027.1.2" });
  expect(downloaded()).toEqual(filesOf("2027.1.2"));
});

// The updater's state is worked out from the channel chosen now, never kept from an earlier one.
test("switching channels drops the old channel's download and installs the new channel's version", async () => {
  fakeTime();
  choose({ channel: "latest", automatic: true });
  const idle = { seconds: 10 * 60 };
  const { updater, installed, settled } = startUpdater(
    gitHub([pre, stable], stable),
    { idle },
  );
  idle.seconds = 0;
  expect(await settled()).toMatchObject({ version: "2027.2.1" });

  updater.setChannel("stable");
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
  await expect.poll(downloaded).toEqual(filesOf("2027.1.2"));
  idle.seconds = 10 * 60;
  vi.advanceTimersByTime(30_000);
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

test("the old channel's list, answering after the new one's, changes nothing", async () => {
  const github = gitHub([pre, stable], stable);
  const { updater, settled } = startUpdater(github);
  await settled();
  const letGo = github.hold("latest");
  updater.check();
  await expect.poll(() => github.held.size).toBe(1);
  updater.setChannel("latest");
  expect(await settled()).toEqual({ state: "ready", version: "2027.2.1" });

  letGo();
  await expect.poll(() => github.held.size).toBe(0);
  await flush();
  expect(await settled()).toEqual({ state: "ready", version: "2027.2.1" });
});

test("after switching channels, a check that fails offers nothing of the old channel", async () => {
  choose({ channel: "latest" });
  const github = gitHub([pre, stable], stable);
  const { updater, installed, settled, consent } = startUpdater(github);
  updater.check();
  expect(await settled()).toMatchObject({ version: "2027.2.1" });

  github.broken.set("latest", "503");
  updater.setChannel("stable");
  expect(await settled()).toEqual({
    state: "failed",
    version: null,
    reason: "check",
  });
  consent("2027.2.1");
  await flush();
  expect(await settled()).toMatchObject({ state: "failed", reason: "check" });
  expect(installed).toEqual([]);
});

test("a failed download stays shown when a later check fails too", async () => {
  const github = gitHub([stable], stable);
  github.broken.set(packageOf("2027.1.2"), "503");
  const { updater, settled } = startUpdater(github);
  const failed = { state: "failed", version: "2027.1.2", reason: "download" };
  expect(await settled()).toEqual(failed);

  github.broken.set("latest", "503");
  updater.check();
  expect(await settled()).toEqual(failed);
});

// The download folder has one owner, which leaves nothing of a failed download and recovers from
// a failure to prepare it.
test("a download cut off midway leaves nothing in the download folder", async () => {
  const github = gitHub([stable], stable);
  github.broken.set(packageOf("2027.1.2"), "cut");
  const { settled } = startUpdater(github);
  expect(await settled()).toMatchObject({
    state: "failed",
    reason: "download",
  });
  await expect.poll(downloaded).toEqual([]);
});

// Even when the refused file cannot be removed, nothing carries the installer's name: it takes the
// name only after its SHA-256 matched.
test("a refused download that cannot be removed never has the installer's name", async () => {
  const tampered = release("2027.1.2", {
    listed: "the installer that was signed",
    stable: "stable",
  });
  const github = gitHub([tampered], tampered);
  github.beforeEnd.set(packageOf("2027.1.2"), () =>
    chmodTree(join(home, "Updates"), 0o500),
  );
  const { installed, settled } = startUpdater(github);
  expect(await settled()).toMatchObject({ state: "failed", reason: "verify" });
  chmodTree(join(home, "Updates"), 0o700);
  expect(downloaded()).not.toContain(packageOf("2027.1.2"));
  expect(installed).toEqual([]);
});

test("a download folder that cannot be made fails that download only, and the next one works", async () => {
  writeFileSync(join(home, "blocker"), "");
  const { installed, settled, consent } = startUpdater(
    gitHub([stable], stable),
    { folder: join(home, "blocker", "Updates") },
  );
  expect(await settled()).toMatchObject({
    state: "failed",
    reason: "download",
  });

  rmSync(join(home, "blocker"));
  consent("2027.1.2");
  expect(await settled()).toMatchObject({ state: "ready" });
  consent("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

// The built-in updater can fail to get the update ready, as when Squirrel's Update.exe ends with an
// error, or refuse to restart into it. Try again then gets it ready again, or, when the built-in
// updater installed it already, only restarts.
test.each([
  {
    how: "fails to get it ready",
    starts: ["fails"] as const,
    refuses: 0,
    handOvers: 2,
  },
  { how: "refuses to restart", starts: [] as const, refuses: 1, handOvers: 1 },
])(
  "a built-in updater that $how leaves the app open, saying so, and Try again then Restart to update restarts, after $handOvers hand-over(s)",
  async ({ starts, refuses, handOvers }) => {
    const { installed, settled, consent, status, restarts } = startUpdater(
      gitHub([stable], stable),
      { starts: [...starts], refuses },
    );
    await settled();
    consent("2027.1.2");
    await expect.poll(status).toEqual({
      state: "failed",
      version: "2027.1.2",
      reason: "install",
    });
    expect(restarts).toEqual([]);
    expect(
      JSON.parse(readFileSync(join(home, "updates.json"), "utf8")).unresolved,
    ).toEqual(["2027.1.2"]);

    consent("2027.1.2");
    expect(await settled()).toMatchObject({ state: "ready" });
    consent("2027.1.2");
    await expect.poll(() => restarts).toEqual(["restart"]);
    expect(installed).toHaveLength(handOvers);
  },
);

// The built-in updater's operations do not overlap: one the app stopped waiting for still ends with
// its own answer, and a later hand-over waits for that end, so the late answer never reaches it.
test("a hand-over after one the app stopped waiting for waits for that one to end, and its late error does not fail it", async () => {
  fakeTime();
  const { consent, settled, status, installed, restarts, failLaunch, native } =
    startUpdater(gitHub([stable], stable), { starts: ["hangs", "starts"] });
  await settled();
  consent("2027.1.2");
  await expect.poll(() => installed).toHaveLength(1);
  vi.advanceTimersByTime(5 * 60 * 1000);
  await expect
    .poll(status)
    .toMatchObject({ state: "failed", reason: "install" });
  consent("2027.1.2");
  await expect.poll(status).toMatchObject({ state: "ready" });
  consent("2027.1.2");
  // Turns of the event loop enough for a hand-over that did not wait to have handed its feed over:
  // its files are copied first.
  for (let turn = 0; turn < 100 && native.checks < 2; turn++) await flush();
  expect(native.checks).toBe(1);
  failLaunch();
  await expect.poll(() => restarts).toEqual(["restart"]);
  expect(native.checks).toBe(2);
});

// A timeout ends the app's wait, not the built-in updater's work: when that work installs the
// version after all, the app keeps the fact, and Try again has only the restart left.
test("a hand-over the app stopped waiting for whose update the built-in updater then installs leaves only the restart to Try again", async () => {
  fakeTime();
  const github = gitHub([stable], stable);
  const { consent, settled, status, installed, restarts, takeOver, native } =
    startUpdater(github, { starts: ["hangs"] });
  await settled();
  consent("2027.1.2");
  await expect.poll(() => installed).toHaveLength(1);
  vi.advanceTimersByTime(5 * 60 * 1000);
  await expect
    .poll(status)
    .toMatchObject({ state: "failed", reason: "install" });
  takeOver();
  // The operation's end: its feed goes, then the app hears what it installed.
  await expect
    .poll(() =>
      readdirSync(join(home, "Updates")).some((name) =>
        name.startsWith("feed-"),
      ),
    )
    .toBe(false);
  await flush();
  consent("2027.1.2");
  await expect.poll(status).toEqual({ state: "ready", version: "2027.1.2" });
  consent("2027.1.2");
  await expect.poll(() => restarts).toEqual(["restart"]);
  expect([native.checks, installed.length]).toEqual([1, 1]);
  expect(
    github.downloads.filter((each) => each === packageOf("2027.1.2")),
  ).toHaveLength(1);
});

// A kept download whose file changed after it was checked is not handed over: what the built-in
// updater reads is what the signed list signed.
test("a kept file changed after the download was ready fails the hand-over as a mismatch, and nothing reaches the built-in updater", async () => {
  const { consent, settled, status, native } = startUpdater(
    gitHub([stable], stable),
  );
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
  const [kept] = readdirSync(join(home, "Updates"), { recursive: true })
    .map(String)
    .filter((each) => each.endsWith(".nupkg"));
  writeFileSync(join(home, "Updates", kept ?? ""), "installer of someone else");
  consent("2027.1.2");
  await expect.poll(status).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "verify",
  });
  expect(native.checks).toBe(0);
});

// A platform that finds at the hand-over that the installation can no longer update itself says
// why, and the window says it with the failure.
test("a feed that cannot be made because the app can no longer be written fails the hand-over with that reason", async () => {
  const github = gitHub([stable], stable);
  const updater = createUpdater({
    version: "2027.1.1",
    unsupported: null,
    settingsFile: join(home, "updates.json"),
    folder: join(home, "Updates"),
    releases: "https://api.github.com/repos/yourterms/yourterms/releases",
    fetch: github.fetch,
    idleSeconds: () => 0,
    platform: {
      ...windows,
      feed: async () => {
        throw new CannotUpdate("readOnly");
      },
    },
    builtIn: {
      prepare: async () => {},
      restart: () => new Promise(() => {}),
    },
    onChange: () => {},
  });
  updater.start();
  await expect.poll(() => updater.state().status.state).toBe("ready");
  const shown = updater.state().status;
  updater.install("2027.1.2", "action" in shown ? shown.action : 0);
  await expect
    .poll(() => updater.state().status)
    .toMatchObject({
      state: "failed",
      version: "2027.1.2",
      reason: "readOnly",
    });
});

// A restart the built-in updater refuses on a later turn, or that does not happen, ends the
// hand-over as a failure: checks and choices work again, and the version stays installed, so Try
// again leaves only the restart.
test.each([
  { how: "refused on a later turn", late: 1, after: 0 },
  { how: "not happening within 30 seconds", late: 0, after: 30_000 },
])(
  "a restart $how fails with Try again, which then only restarts",
  async ({ late, after }) => {
    fakeTime();
    const github = gitHub([stable], stable);
    const { updater, consent, settled, status, restarts, native } =
      startUpdater(github);
    native.late = late;
    await settled();
    consent("2027.1.2");
    await expect.poll(() => native.checks).toBe(1);
    // The fake's quitAndInstall records a restart it takes, and the app does not quit here.
    await expect.poll(() => restarts.length + (late ? 1 : 0)).toBe(1);
    vi.advanceTimersByTime(after);
    await expect.poll(status).toEqual({
      state: "failed",
      version: "2027.1.2",
      reason: "install",
    });
    expect(native.listenerCount("error")).toBe(0);
    updater.setChannel("latest");
    expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
    consent("2027.1.2");
    await expect.poll(() => restarts.length).toBe(late ? 1 : 2);
    expect(native.checks).toBe(1);
    // Each restart's listener went with its operation; the one under way has its own.
    expect(native.listenerCount("error")).toBe(1);
  },
);

// The restart is one of the built-in updater's operations, so a later hand-over's answer cannot
// reach it: B, installed and held back, restarts only once C's preparation, which the app stopped
// waiting for, has ended, and C's late error fails C alone.
test("a restart into an installed version waits for another version's preparation to end, and that one's late error does not fail it", async () => {
  fakeTime();
  const github = gitHub([pre, stable], stable);
  const {
    updater,
    consent,
    settled,
    status,
    restarts,
    native,
    takeOver,
    failLaunch,
  } = startUpdater(github, { starts: ["waits", "hangs"] });
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
  consent("2027.1.2");
  await expect.poll(() => native.checks).toBe(1);
  updater.setFilesHeld(true);
  takeOver();
  await expect.poll(status).toEqual({ state: "asking", version: "2027.1.2" });
  updater.setFilesHeld(false);
  updater.setChannel("latest");
  expect(await settled()).toEqual({ state: "ready", version: "2027.2.1" });
  consent("2027.2.1");
  await expect.poll(() => native.checks).toBe(2);
  vi.advanceTimersByTime(5 * 60 * 1000);
  await expect
    .poll(status)
    .toMatchObject({ state: "failed", reason: "install" });
  updater.setChannel("stable");
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
  consent("2027.1.2");
  for (let turn = 0; turn < 100 && restarts.length === 0; turn++) await flush();
  expect(restarts).toEqual([]);
  failLaunch();
  await expect.poll(() => restarts).toEqual(["restart"]);
  for (let turn = 0; turn < 10; turn++) await flush();
  expect(status()).toEqual({ state: "installing", version: "2027.1.2" });
});

// A version installed late changes what a ready offer rests on: B's Restart, ready because B was
// installed, is worked out again once C is installed, and leads to a real hand-over, never to a
// failure that the record could not be written.
test("a ready offer of the version installed before is worked out again when another version is installed late", async () => {
  fakeTime();
  const github = gitHub([pre, stable], stable);
  const { updater, consent, settled, status, restarts, native, takeOver } =
    startUpdater(github, { starts: ["waits", "hangs"] });
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
  consent("2027.1.2");
  await expect.poll(() => native.checks).toBe(1);
  updater.setFilesHeld(true);
  takeOver();
  await expect.poll(status).toEqual({ state: "asking", version: "2027.1.2" });
  updater.setFilesHeld(false);
  updater.setChannel("latest");
  expect(await settled()).toEqual({ state: "ready", version: "2027.2.1" });
  consent("2027.2.1");
  await expect.poll(() => native.checks).toBe(2);
  vi.advanceTimersByTime(5 * 60 * 1000);
  await expect
    .poll(status)
    .toMatchObject({ state: "failed", reason: "install" });
  updater.setChannel("stable");
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
  const before = updater.state().status;
  // C's preparation ends after all: C is what Squirrel now has installed.
  takeOver();
  await expect.poll(() => updater.state().status).not.toEqual(before);
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
  consent("2027.1.2");
  await expect.poll(() => restarts).toEqual(["restart"]);
  expect(native.checks).toBe(3);
});

// A feed that cannot be made removes what it copied, so a version keeps one copy of its package
// however often its hand-over finds the kept file changed.
test("hand-overs whose copies no longer match leave no feed and one package on disk", async () => {
  const github = gitHub([stable], stable);
  const { consent, settled, status, native } = startUpdater(github);
  const under = (suffix: string) =>
    readdirSync(join(home, "Updates"), { recursive: true })
      .map(String)
      .filter((each) => each.endsWith(suffix));
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) consent("2027.1.2");
    expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
    expect(under(".nupkg")).toHaveLength(1);
    writeFileSync(join(home, "Updates", under(".nupkg")[0] ?? ""), "changed");
    consent("2027.1.2");
    await expect.poll(status).toMatchObject({ reason: "verify" });
    await expect.poll(() => under(".nupkg").length).toBe(0);
    expect(
      readdirSync(join(home, "Updates")).filter((name) =>
        name.startsWith("feed-"),
      ),
    ).toEqual([]);
  }
  expect(native.checks).toBe(0);
});

// What the built-in updater installed stays installed, so the question's Restart has only the
// restart left: no second write of the record, which holds the version already.
test("the question's Restart for an update the built-in updater installed restarts, even when the record can no longer be written", async () => {
  const { updater, consent, installed, restarts, takeOver, status, native } =
    startUpdater(gitHub([stable], stable), { starts: ["waits"] });
  await expect.poll(status).toEqual({ state: "ready", version: "2027.1.2" });
  consent("2027.1.2");
  await expect.poll(() => installed).toHaveLength(1);
  updater.setFilesHeld(true);
  takeOver();
  await expect.poll(status).toEqual({ state: "asking", version: "2027.1.2" });
  // Writing the profile goes through this name, which a folder now holds.
  mkdirSync(join(home, "updates.json.tmp"));
  consent("2027.1.2");
  await expect.poll(() => restarts).toEqual(["restart"]);
  expect(native.checks).toBe(1);
});

// A switch of channel drops the offer and its download, not what the built-in updater installed:
// the other channel's same version restarts on a click.
test("an update the built-in updater installed, offered again on another channel, restarts on a click with no new download or hand-over", async () => {
  const github = gitHub([stable], stable);
  const { updater, settled, consent, takeOver, status, restarts, native } =
    startUpdater(github, { starts: ["waits"] });
  await expect.poll(status).toEqual({ state: "ready", version: "2027.1.2" });
  consent("2027.1.2");
  await expect.poll(() => native.checks).toBe(1);
  updater.setFilesHeld(true);
  takeOver();
  await expect.poll(status).toEqual({ state: "asking", version: "2027.1.2" });
  updater.setFilesHeld(false);
  updater.setChannel("latest");
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
  consent("2027.1.2");
  await expect.poll(() => restarts).toEqual(["restart"]);
  expect(
    github.downloads.filter((each) => each === packageOf("2027.1.2")),
  ).toHaveLength(1);
  expect(native.checks).toBe(1);
});

// Each hand-over's feed goes with its operation's end, and one the app left as it closed goes at the
// next start, so a version keeps one copy of its package on disk however often a try is cut off.
test("hand-overs cut off by the app closing leave one copy of the package on disk", async () => {
  const github = gitHub([stable], stable);
  const packages = () =>
    readdirSync(join(home, "Updates"), { recursive: true }).filter((each) =>
      String(each).endsWith(".nupkg"),
    ).length;
  for (let start = 0; start < 3; start++) {
    const { settled, consent, installed } = startUpdater(github, {
      starts: ["hangs"],
    });
    if (start > 0) {
      expect(await settled()).toMatchObject({ reason: "unfinished" });
      consent("2027.1.2");
    }
    expect(await settled()).toMatchObject({ state: "ready" });
    expect(packages()).toBe(1);
    consent("2027.1.2");
    await expect.poll(() => installed).toHaveLength(1);
  }
  expect(
    github.downloads.filter((each) => each === packageOf("2027.1.2")),
  ).toHaveLength(1);
});

// The acceptance test: an installer that is not the one its signed list names is never
// installed, and its download is deleted.
test("a release whose installer was swapped after signing is refused", async () => {
  const tampered = release("2027.1.2", {
    listed: "the installer that was signed",
    stable: "stable",
  });
  const { updater, installed, settled, consent } = startUpdater(
    gitHub([tampered], tampered),
  );
  updater.check();
  await settled();
  consent("2027.1.2");
  expect(await settled()).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "verify",
  });
  expect(installed).toEqual([]);
  await expect.poll(downloaded).toEqual([]);
});

test("the member's choices start as Stable and asking first, and are kept for the next start", () => {
  const github = gitHub([], null);
  const first = startUpdater(github).updater;
  expect(first.state()).toMatchObject({ channel: "stable", automatic: false });
  first.setChannel("latest");
  first.setAutomatic(true);

  const next = startUpdater(github).updater;
  expect(next.state()).toMatchObject({ channel: "latest", automatic: true });
});

test("a choice that cannot be saved is not applied, and the window hears the choice in force", () => {
  const { updater, told } = startUpdater(gitHub([], null), {
    settingsFile: join(home, "missing", "updates.json"),
  });
  updater.setAutomatic(true);
  expect(updater.state().automatic).toBe(false);
  expect(told.at(-1)?.automatic).toBe(false);
});

// updates.json held only the member's choices in 2026.12.1, the first release: the next version
// reads them as they were, with no install unresolved, and records the version before it hands it
// over.
test("the choices 2026.12.1 saved are kept, and the version is recorded before its installer starts", async () => {
  writeFileSync(
    join(home, "updates.json"),
    '{"channel":"stable","automatic":true}\n',
  );
  const { installed } = startUpdater(gitHub([stable], stable), {
    idle: { seconds: 10 * 60 },
  });
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
  expect(JSON.parse(readFileSync(join(home, "updates.json"), "utf8"))).toEqual({
    channel: "stable",
    automatic: true,
    unresolved: ["2027.1.2"],
  });
});

test("an install that failed is not tried again by itself after the app restarts, and Try again downloads it once for Restart to update", async () => {
  choose({ channel: "stable", automatic: true });
  const github = gitHub([stable], stable);
  const idle = { seconds: 10 * 60 };
  const first = startUpdater(github, { idle, starts: ["fails"] });
  await expect.poll(first.status).toMatchObject({ reason: "install" });

  const next = startUpdater(github, { idle, starts: ["starts"] });
  expect(await next.settled()).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "unfinished",
  });
  expect(
    github.downloads.filter((name) => name === packageOf("2027.1.2")),
  ).toHaveLength(1);
  next.consent("2027.1.2");
  expect(await next.settled()).toMatchObject({ state: "ready" });
  expect(
    github.downloads.filter((name) => name === packageOf("2027.1.2")),
  ).toHaveLength(2);
  expect(next.installed).toEqual([]);
  next.consent("2027.1.2");
  await expect.poll(() => next.installed).toEqual(["installer of 2027.1.2"]);
});

test("the app opening as a recorded version clears it and the older ones, and keeps the newer", () => {
  choose({
    channel: "stable",
    automatic: false,
    unresolved: ["2027.1.2", "2027.2.1", "2027.3.1"],
  });
  startUpdater(gitHub([], null), { version: "2027.2.1" });
  expect(JSON.parse(readFileSync(join(home, "updates.json"), "utf8"))).toEqual({
    channel: "stable",
    automatic: false,
    unresolved: ["2027.3.1"],
  });
});

// The built-in updater takes a moment to get the update ready, and the member may come back
// meanwhile. A plain Restart to update accepts no loss of files: one attached meanwhile keeps the
// app open once it is ready, and the updater asks, as the click would have; the question's Restart
// then restarts without handing the update over again. The version stays recorded, as the built-in
// updater may have installed it already.
test("a file attached while the built-in updater gets a click's update ready holds the restart and asks, and the question's Restart restarts", async () => {
  const github = gitHub([stable], stable);
  const { updater, installed, restarts, takeOver, status, consent } =
    startUpdater(github, { starts: ["waits"] });
  await expect.poll(status).toEqual({ state: "ready", version: "2027.1.2" });
  consent("2027.1.2");
  await expect.poll(() => installed).toHaveLength(1);
  expect(status()).toEqual({ state: "installing", version: "2027.1.2" });
  updater.setFilesHeld(true);
  takeOver();
  await expect.poll(status).toEqual({ state: "asking", version: "2027.1.2" });
  expect(restarts).toEqual([]);
  expect(
    JSON.parse(readFileSync(join(home, "updates.json"), "utf8")).unresolved,
  ).toEqual(["2027.1.2"]);
  consent("2027.1.2");
  await expect.poll(() => restarts).toEqual(["restart"]);
  expect(installed).toHaveLength(1);
});

// Once installed, only the restart is left: the next time the member is away it restarts, with no
// second hand-over.
test("an automatic update whose member came back while the built-in updater got it ready keeps the app open, and restarts when they are away again", async () => {
  fakeTime();
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 10 * 60 };
  const github = gitHub([stable], stable);
  const { updater, installed, restarts, takeOver, status, native } =
    startUpdater(github, { idle, starts: ["waits"] });
  await expect.poll(() => installed).toHaveLength(1);
  idle.seconds = 0;
  takeOver();
  await expect.poll(status).toEqual({ state: "ready", version: "2027.1.2" });
  expect(restarts).toEqual([]);
  expect(updater.state().status).toMatchObject({ installsWhenAway: true });
  idle.seconds = 10 * 60;
  vi.advanceTimersByTime(30_000);
  await expect.poll(() => restarts).toEqual(["restart"]);
  expect(native.checks).toBe(1);
});

test("a clicked update restarts the app once the built-in updater has it ready, whoever is at the computer", async () => {
  const github = gitHub([stable], stable);
  const { settled, consent, installed, restarts, takeOver } = startUpdater(
    github,
    { starts: ["waits"] },
  );
  await settled();
  consent("2027.1.2");
  await expect.poll(() => installed).toHaveLength(1);
  expect(restarts).toEqual([]);
  takeOver();
  await expect.poll(() => restarts).toEqual(["restart"]);
});

// The built-in updater's feed is a folder of its own beside the checked files, which are kept,
// with Squirrel's RELEASES the same bytes as the release's list.
test("the built-in updater gets copies of the checked files alone, the list under Squirrel's name", async () => {
  const github = gitHub([stable], stable);
  const feed: Record<string, string> = {};
  const updater = createUpdater({
    version: "2027.1.1",
    unsupported: null,
    settingsFile: join(home, "updates.json"),
    folder: join(home, "Updates"),
    releases: "https://api.github.com/repos/yourterms/yourterms/releases",
    fetch: github.fetch,
    idleSeconds: () => 0,
    platform: windows,
    builtIn: {
      prepare: async (url) => {
        for (const name of readdirSync(url))
          feed[name] = readFileSync(join(url, name), "utf8");
      },
      restart: () => new Promise(() => {}),
    },
    onChange: () => {},
  });
  updater.start();
  await expect.poll(() => updater.state().status.state).toBe("ready");
  const shown = updater.state().status;
  updater.install("2027.1.2", "action" in shown ? shown.action : 0);
  await expect.poll(() => Object.keys(feed).length).toBe(2);
  expect(feed).toEqual({
    RELEASES: "list of 2027.1.2",
    [packageOf("2027.1.2")]: "installer of 2027.1.2",
  });
  // The feed goes once the built-in updater is done with it.
  await expect
    .poll(() =>
      readdirSync(join(home, "Updates")).filter((name) =>
        name.startsWith("feed-"),
      ),
    )
    .toEqual([]);
});

// A start removes what earlier versions of the updater left: the installers they handed over and
// their record of attempts.
test("a start removes what the updater of an earlier version left", async () => {
  const folder = join(home, "Updates");
  mkdirSync(join(folder, "handover"), { recursive: true });
  writeFileSync(
    join(folder, "handover", "YourTerms-Setup-2027.1.2-x64.exe"),
    "",
  );
  writeFileSync(join(folder, "update.log"), "an attempt\r\n");
  const { settled } = startUpdater(gitHub([], null));
  await settled();
  expect(readdirSync(folder)).toEqual([]);
});

// Squirrel may still finish later, so the version stays recorded, as after any failed hand-over.
test("a built-in updater that has not got the update ready within five minutes fails it, the app left open", async () => {
  fakeTime();
  const { consent, settled, status, installed, restarts } = startUpdater(
    gitHub([stable], stable),
    { starts: ["hangs"] },
  );
  await settled();
  consent("2027.1.2");
  await expect.poll(() => installed).toHaveLength(1);
  vi.advanceTimersByTime(5 * 60 * 1000 - 1);
  expect(status()).toEqual({ state: "installing", version: "2027.1.2" });
  vi.advanceTimersByTime(1);
  await expect.poll(status).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "install",
  });
  expect(restarts).toEqual([]);
});

test("a hand-over that fails after the next check was due checks once at once, then at the usual pace", async () => {
  fakeTime();
  const github = gitHub([stable], stable);
  const { consent, settled, status, failLaunch, installed } = startUpdater(
    github,
    { starts: ["hangs"] },
  );
  const checks = () =>
    github.requests.filter((name) => name === "latest").length;
  await settled();
  consent("2027.1.2");
  await expect.poll(() => installed).toHaveLength(1);
  // The clock passes the next check while the built-in updater works, within its five minutes.
  vi.setSystemTime(Date.now() + 5 * 60 * 60 * 1000);
  vi.advanceTimersByTime(60 * 1000);
  expect(checks()).toBe(1);

  failLaunch();
  await expect.poll(status).toMatchObject({ reason: "install" });
  vi.advanceTimersByTime(1);
  await settled();
  expect(checks()).toBe(2);
  vi.advanceTimersByTime(4 * 60 * 60 * 1000 - 1000);
  await settled();
  expect(checks()).toBe(2);
  vi.advanceTimersByTime(1000);
  await settled();
  expect(checks()).toBe(3);
});

test("checks and a switch of channel asked for while the app starts make one check, on the chosen channel", async () => {
  const github = gitHub([pre, stable], stable);
  const { updater, settled } = startUpdater(github);
  updater.check();
  updater.setChannel("latest");
  updater.check();
  expect(await settled()).toEqual({ state: "ready", version: "2027.2.1" });
  expect(github.requests).toEqual([
    "list",
    "SHA256SUMS",
    "SHA256SUMS.sig",
    listOf("2027.2.1"),
    packageOf("2027.2.1"),
  ]);
});

test("a download that stops sending fails after a minute without bytes, and Try again downloads it", async () => {
  fakeTime();
  const github = gitHub([stable], stable);
  github.broken.set(packageOf("2027.1.2"), "stall");
  const { consent, status, installed } = startUpdater(github);
  // Its first bytes came.
  // The list and the package's first bytes came.
  await expect.poll(status).toMatchObject({ percent: 56 });
  vi.advanceTimersByTime(60_000);
  await expect.poll(status).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "download",
  });

  github.broken.delete(packageOf("2027.1.2"));
  consent("2027.1.2");
  await expect.poll(status).toMatchObject({ state: "ready" });
  consent("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

test("a window that cannot be told, as one being closed, does not stop the updater", async () => {
  fakeTime();
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 0 };
  const { installed, settled } = startUpdater(gitHub([stable], stable), {
    idle,
    onChange: () => {
      throw new Error("Object has been destroyed");
    },
  });
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
  idle.seconds = 10 * 60;
  vi.advanceTimersByTime(30_000);
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

test("switching channels never tells the window the new channel with the old channel's version", async () => {
  choose({ channel: "latest" });
  const { updater, settled, told } = startUpdater(
    gitHub([pre, stable], stable),
  );
  expect(await settled()).toMatchObject({ version: "2027.2.1" });
  updater.setChannel("stable");
  expect(await settled()).toMatchObject({ version: "2027.1.2" });
  const mixed = told.filter(
    ({ channel, status }) =>
      channel === "stable" &&
      "version" in status &&
      status.version === "2027.2.1",
  );
  expect(mixed).toEqual([]);
});

// The check timer counts on the clock it was set by; the computer's clock set back meanwhile
// makes it fire before the check is due.
test("a check timer that fires before the check is due waits out the rest, then checks", async () => {
  fakeTime();
  const github = gitHub([stable], stable);
  const { settled } = startUpdater(github);
  const checks = () =>
    github.requests.filter((name) => name === "latest").length;
  await settled();
  vi.setSystemTime(Date.now() - 60_000);
  vi.advanceTimersByTime(4 * 60 * 60 * 1000);
  await settled();
  expect(checks()).toBe(1);
  vi.advanceTimersByTime(60_000);
  await settled();
  expect(checks()).toBe(2);
});

// What another program holds for a moment, as an antivirus scan, cannot be read: the updater
// waits and reads it again, and never takes it for an empty profile.
// Windows has no mode that denies reading a file, and root reads it whatever its mode.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a profile that cannot be read for a moment keeps the handed-over installer and every recorded version, nothing is written over it, and the half-minute look reads it again",
  async () => {
    fakeTime();
    choose({ channel: "stable", automatic: true });
    const github = gitHub([stable], stable);
    const idle = { seconds: 10 * 60 };
    const first = startUpdater(github, { idle });
    await expect.poll(() => first.installed).toHaveLength(1);
    const settings = join(home, "updates.json");
    chmodSync(settings, 0o000);

    const reopened = startUpdater(github, { idle });
    await expect.poll(reopened.status).toEqual({
      state: "failed",
      version: null,
      reason: "unread",
    });
    reopened.updater.setAutomatic(false);
    expect(downloaded()).toEqual(filesOf("2027.1.2"));
    chmodSync(settings, 0o600);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({
      channel: "stable",
      automatic: true,
      unresolved: ["2027.1.2"],
    });

    vi.advanceTimersByTime(30_000);
    expect(await reopened.settled()).toMatchObject({ reason: "unfinished" });
    reopened.updater.setAutomatic(false);
    reopened.updater.setAutomatic(true);
    await reopened.settled();
    expect(
      github.downloads.filter((name) => name === packageOf("2027.1.2")),
    ).toHaveLength(1);
    expect(JSON.parse(readFileSync(settings, "utf8")).unresolved).toEqual([
      "2027.1.2",
    ]);
  },
);

test("a handover whose version cannot be written to the profile hands nothing to the built-in updater, and says so", async () => {
  choose({ channel: "stable", automatic: true });
  // Writing the profile goes through this name, which a folder now holds.
  mkdirSync(join(home, "updates.json.tmp"));
  const { installed, status } = startUpdater(gitHub([stable], stable), {
    idle: { seconds: 10 * 60 },
  });
  await expect.poll(status).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "unrecorded",
  });
  expect(installed).toEqual([]);
  expect(JSON.parse(readFileSync(join(home, "updates.json"), "utf8"))).toEqual({
    channel: "stable",
    automatic: true,
  });
});

test("the profile holds the version, and every version recorded before it, when the built-in updater gets it", async () => {
  choose({ channel: "stable", automatic: true, unresolved: ["2027.2.1"] });
  const { recorded } = startUpdater(gitHub([stable], stable), {
    idle: { seconds: 10 * 60 },
  });
  await expect.poll(() => recorded).toEqual([["2027.2.1", "2027.1.2"]]);
});

test("a release whose signed list names its package but which lacks the file is not offered", async () => {
  const next = release("2027.1.2", { stable: "stable", withInstaller: false });
  const { settled } = startUpdater(gitHub([next], next));
  expect(await settled()).toEqual({ state: "current" });
});

// A check under way while the computer's clock is set back ends with its next check further away
// than an interval on the new clock: the updater checks again an interval later all the same.
test("a clock set back during a check checks again within the interval", async () => {
  fakeTime();
  const github = gitHub([stable], stable);
  const letGo = github.hold("latest");
  const { settled } = startUpdater(github);
  const checks = () =>
    github.requests.filter((name) => name === "latest").length;
  await expect.poll(checks).toBe(1);
  vi.setSystemTime(Date.now() - 24 * 60 * 60 * 1000);
  letGo();
  await settled();
  vi.advanceTimersByTime(4 * 60 * 60 * 1000);
  await settled();
  expect(checks()).toBe(2);
});

// This updater only writes its own object whole, so a file of any other shape holds no record.
test.each([
  ["null", "null"],
  ["an array", '["2027.1.2"]'],
  ["a number", "42"],
  [
    "fields of the wrong types",
    '{"channel":1,"automatic":"yes","unresolved":"2027.1.2"}',
  ],
])(
  "a profile holding %s reads as the defaults, and the app checks",
  async (_, text) => {
    writeFileSync(join(home, "updates.json"), text);
    const { updater, settled } = startUpdater(gitHub([stable], stable));
    expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
    expect(updater.state()).toMatchObject({
      channel: "stable",
      automatic: false,
    });
  },
);

// The built-in updater's restart closes the windows before it can fail; the app opens one again,
// so the failure is in front of the member, and only when the restart fails.
test("a restart that fails reopens the window, and one that is under way does not", async () => {
  const reopened: string[] = [];
  const failing = reopenOnFailure(
    {
      prepare: async () => {},
      restart: () => Promise.reject(new Error("refused later")),
    },
    () => reopened.push("window"),
  );
  await expect(failing.restart()).rejects.toThrow("refused later");
  expect(reopened).toEqual(["window"]);
  const quitting = reopenOnFailure(
    { prepare: async () => {}, restart: () => new Promise(() => {}) },
    () => reopened.push("window"),
  );
  void quitting.restart();
  await flush();
  expect(reopened).toEqual(["window"]);
});
