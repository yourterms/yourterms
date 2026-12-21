import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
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
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import releaseKeys from "../../../../packages/protocol/src/release-key.json" with {
  type: "json",
};
import type { Updates } from "../preload/bridge.ts";
import { isRelease } from "./update-core.ts";
import {
  createUpdater,
  type Platform,
  removeReplaced,
  runInstaller,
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

const sha256 = (bytes: string) =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * A release as GitHub's REST API lists it (the fields the updater reads), with its files: the
 * Windows installer, the Mac app's zip, and the list of SHA-256 sums the release skill publishes
 * beside them, which lists `listed`'s sum for the installer, under the installer's name in
 * `listsVersion`, and the zip's own. `latest` signs the list in `SHA256SUMS.sig` (`null` for no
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
  const installer = `installer of ${version}`;
  const name = `YourTerms-Setup-${version}-x64.exe`;
  const zip = `zip of ${version}`;
  const sums = `${sha256(listed)}  YourTerms-Setup-${listsVersion}-x64.exe\n${sha256(zip)}  YourTerms-${version}-mac-arm64.zip\n`;
  const files: Record<string, string> = {
    [name]: installer,
    [`YourTerms-${version}-mac-arm64.zip`]: zip,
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
      // Without its installer, the release still lists the installer's sum.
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

/** An updater on GitHub `github`; `installed` records each installer handed over, the moment it is. */
function startUpdater(
  github: ReturnType<typeof gitHub>,
  {
    version = "2027.1.1",
    idle = { seconds: 0 },
    folder = join(home, "Updates"),
    settingsFile = join(home, "updates.json"),
    starts = [] as ("starts" | "fails" | "throws" | "hangs" | "waits")[],
    onChange = (_: Updates) => {},
    platform = "win32" as Platform,
    prepare = undefined as
      | ((zip: string, version: string) => Promise<void>)
      | undefined,
  } = {},
) {
  const installed: string[] = [];
  /** The versions the profile held unresolved at each launch. */
  const recorded: unknown[] = [];
  const told: Updates[] = [];
  /** Fails the launch that hangs, as an installer that never takes over. */
  let failLaunch = () => {};
  /** Lets the launch that waits take over, as its installer does once it has started. */
  let takeOver = () => {};
  /** Whether what macOS's preparing unpacked was beside each installer handed over. */
  const handed: boolean[] = [];
  /** Each time the app closed, and each installer it stopped after it took over. */
  const quits: string[] = [];
  const stops: string[] = [];
  const updater = createUpdater({
    version,
    platform,
    supported: true,
    settingsFile,
    folder,
    releases: "https://api.github.com/repos/yourterms/yourterms/releases",
    fetch: github.fetch,
    idleSeconds: () => idle.seconds,
    prepare,
    install: (file) => {
      const start = starts.shift();
      const stop = () => stops.push(file);
      if (start === "throws") throw new Error("spawn EINVAL");
      if (start === "hangs")
        return new Promise<() => void>((_, reject) => {
          failLaunch = () =>
            reject(new Error("the installer said nothing within a minute"));
        });
      if (start === "fails")
        return Promise.reject(
          new Error("the installer said nothing within a minute"),
        );
      installed.push(readFileSync(file, "utf8"));
      recorded.push(JSON.parse(readFileSync(settingsFile, "utf8")).unresolved);
      handed.push(nodeFs.existsSync(`${file}.unpacked`));
      if (start === "waits")
        return new Promise<() => void>((resolve) => {
          takeOver = () => resolve(stop);
        });
      return Promise.resolve(stop);
    },
    quit: () => quits.push("quit"),
    removeEarlier: () =>
      removeReplaced(
        join(home, "Programs", "YourTerms", "YourTerms.exe"),
        join(home, "Programs", "YourTerms"),
        nodeFs,
      ),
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
    failLaunch: () => failLaunch(),
    takeOver: () => takeOver(),
    quits,
    stops,
    recorded,
    handed,
  };
}

/**
 * The files under the download folder, by name, in every offer's folder, without `ready.json`,
 * which only names the folder of the last download that ended ready.
 */
function downloaded(): string[] {
  const folder = join(home, "Updates");
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((each) => each.isFile() && each.name !== "ready.json")
    .map((each) => each.name)
    .sort();
}

// The release GitHub marks latest, promoted with the founder's signature, and a newer pre-release
// that only the automation signed.
const stable = release("2027.1.2", { stable: "stable" });
const pre = release("2027.2.1", { prerelease: true });
const installerOf = (version: string) => `YourTerms-Setup-${version}-x64.exe`;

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

// A Mac app that cannot replace its bundle does nothing either, and the window hears why.
test.each([false, "location", "permission"] as const)(
  "a copy that does not update itself (%s) never reads the release list or touches the download folder",
  async (supported) => {
    mkdirSync(join(home, "Updates"));
    writeFileSync(join(home, "Updates", "kept"), "");
    const fetch = vi.fn(gitHub([stable], stable).fetch);
    const updater = createUpdater({
      version: "0.0.0",
      platform: "darwin",
      supported,
      settingsFile: join(home, "updates.json"),
      folder: join(home, "Updates"),
      releases: "https://api.github.com/repos/yourterms/yourterms/releases",
      fetch,
      idleSeconds: () => 0,
      install: async () => () => {},
      quit: () => {},
      removeEarlier: async () => null,
      onChange: () => {},
    });
    updater.start();
    updater.check();
    expect(fetch).not.toHaveBeenCalled();
    expect(downloaded()).toEqual(["kept"]);
    expect(updater.state().supported).toBe(supported);
  },
);

// The agent host is not asked: an app restart stops nothing it runs (shell.e2e.ts shows a reply
// streaming through one), so Restart to update restarts the app at once.
test("a new version downloads by itself, Automatic updates off, telling its progress, and installs only on Restart to update", async () => {
  fakeTime();
  const github = gitHub([stable], stable);
  const { installed, settled, told, consent, status } = startUpdater(github, {
    idle: { seconds: 60 * 60 },
  });
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
  // The whole installer in one chunk: the window hears 100%, once.
  expect(
    told.flatMap(({ status }) =>
      status.state === "downloading" ? [status.percent] : [],
    ),
  ).toEqual([null, 100]);
  vi.advanceTimersByTime(60 * 60 * 1000);
  expect(installed).toEqual([]);

  consent("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
  expect(status()).toEqual({ state: "installing", version: "2027.1.2" });
  expect(github.requests).toEqual([
    "latest",
    "SHA256SUMS",
    installerOf("2027.1.2"),
  ]);
});

test("the download's progress is the whole percentage of the release's installer size received, told once each", async () => {
  const own = release("2027.1.2", { stable: "stable" });
  const github = gitHub([own], own);
  const installer = own.json.assets.find(
    (each) => each.name === installerOf("2027.1.2"),
  );
  // The release says the installer is 4 times what comes, so the end is 25%.
  if (installer) installer.size *= 4;
  const percents: (number | null)[] = [];
  const { settled } = startUpdater(github, {
    onChange: ({ status }) => {
      if (status.state === "downloading") percents.push(status.percent);
    },
  });
  await settled();
  expect(percents).toEqual([null, 25]);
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
  expect(installed).toEqual(["installer of 2027.1.2"]);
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
  expect(installed).toEqual(["installer of 2027.1.2"]);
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
  await expect.poll(downloaded).toEqual([installerOf("2027.2.1")]);
  consent("2027.2.1");
  await expect.poll(() => installed).toEqual(["installer of 2027.2.1"]);
});

// A click is for the version the member saw: a download started for one offer never becomes
// ready for the next, and a click on a version no longer on offer does nothing.
test("a download of a release that a newer one replaced meanwhile installs nothing, and a click goes only to the version on offer", async () => {
  choose({ channel: "latest" });
  const github = gitHub([stable], stable);
  const letGo = github.hold(installerOf("2027.1.2"));
  const { updater, installed, settled, consent, status } = startUpdater(github);
  await expect
    .poll(status)
    .toEqual({ state: "downloading", version: "2027.1.2", percent: null });

  github.releases = [pre, stable];
  updater.check();
  letGo();
  expect(await settled()).toEqual({ state: "ready", version: "2027.2.1" });
  await expect.poll(downloaded).toEqual([installerOf("2027.2.1")]);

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
    }).filter((each) => String(each).endsWith(".exe"));
    if (kept === "changed on disk")
      writeFileSync(join(home, "Updates", String(file)), "not the installer");
    const { settled, consent, installed } = startUpdater(github);
    expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
    expect(
      github.downloads.filter((each) => each === installerOf("2027.1.2")),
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
    writeFileSync(join(folder, id, `${installerOf("2027.1.2")}.part`), "");
  }
  mkdirSync(join(folder, "5"));
  writeFileSync(join(folder, "5", installerOf("2027.3.1")), "");
  // The installer cannot be downloaded again: only the kept one can make this start ready.
  github.broken.set(installerOf("2027.1.2"), "503");
  expect(await startUpdater(github).settled()).toEqual({
    state: "ready",
    version: "2027.1.2",
  });
  expect(downloaded()).toEqual([installerOf("2027.1.2")]);
  expect(
    github.downloads.filter((each) => each === installerOf("2027.1.2")),
  ).toHaveLength(1);

  github.broken.delete(installerOf("2027.1.2"));
  github.releases = [pre, stable];
  github.latest = pre;
  choose({ channel: "latest" });
  await startUpdater(github).settled();
  await expect.poll(downloaded).toEqual([installerOf("2027.2.1")]);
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
  expect(downloaded()).toEqual([installerOf("2027.1.2")]);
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
  expect(downloaded()).toEqual([installerOf("2027.1.2")]);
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
    installerOf("2027.3.1"),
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
  expect(installed).toEqual(["installer of 2027.1.2"]);
  github.broken.set("SHA256SUMS", "503");
  letGo();
  await settled();
  expect(status()).toEqual({ state: "installing", version: "2027.1.2" });
  expect(downloaded()).toEqual([installerOf("2027.1.2")]);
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
  await expect.poll(downloaded).toEqual([installerOf("2027.1.2")]);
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
  github.broken.set(installerOf("2027.1.2"), "503");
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
  github.broken.set(installerOf("2027.1.2"), "cut");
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
  github.beforeEnd.set(installerOf("2027.1.2"), () =>
    chmodTree(join(home, "Updates"), 0o500),
  );
  const { installed, settled } = startUpdater(github);
  expect(await settled()).toMatchObject({ state: "failed", reason: "verify" });
  chmodTree(join(home, "Updates"), 0o700);
  expect(downloaded()).not.toContain(installerOf("2027.1.2"));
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

// The installer can fail to take over by an error it reports, or by `spawn` throwing.
test.each(["fails", "throws"] as const)(
  "an installer whose launch %s leaves the app open, saying so, and Try again downloads it for Restart to update",
  async (start) => {
    const { installed, settled, consent, status } = startUpdater(
      gitHub([stable], stable),
      { starts: [start, "starts"] },
    );
    await settled();
    consent("2027.1.2");
    await expect.poll(status).toEqual({
      state: "failed",
      version: "2027.1.2",
      reason: "install",
    });
    expect(installed).toEqual([]);
    await expect.poll(downloaded).toEqual([]);

    consent("2027.1.2");
    expect(await settled()).toMatchObject({ state: "ready" });
    consent("2027.1.2");
    await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
  },
);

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
    github.downloads.filter((name) => name === installerOf("2027.1.2")),
  ).toHaveLength(1);
  next.consent("2027.1.2");
  expect(await next.settled()).toMatchObject({ state: "ready" });
  expect(
    github.downloads.filter((name) => name === installerOf("2027.1.2")),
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

// The installer waits for the app to quit before it installs, and the member may open the app
// again meanwhile: its start keeps that installer until the app runs as its version. The record of
// attempts stays, and says each time the app started.
test("an installer handed over outlives the app opening again, until the app runs as its version", async () => {
  choose({ channel: "stable", automatic: true });
  const github = gitHub([stable], stable);
  const first = startUpdater(github, { idle: { seconds: 10 * 60 } });
  await expect.poll(() => first.installed).toHaveLength(1);
  mkdirSync(join(home, "Updates", "left"));
  writeFileSync(
    join(home, "Updates", "left", "YourTerms-Setup-2027.1.0-x64.exe"),
    "",
  );

  writeFileSync(join(home, "Updates", "update.log"), "an attempt\r\n");

  const reopened = startUpdater(github);
  await reopened.settled();
  expect(downloaded()).toEqual([installerOf("2027.1.2"), "update.log"]);

  startUpdater(github, { version: "2027.1.2" });
  await expect.poll(downloaded).toEqual(["update.log"]);
  expect(
    readFileSync(join(home, "Updates", "update.log"), "utf8")
      .split("\r\n")
      .map((line) => line.replace(/^\S+ \S+Z /, "")),
  ).toEqual([
    "an attempt",
    "app 2027.1.1: started",
    "app 2027.1.2: started",
    "",
  ]);
});

// The installer takes a moment to start before it takes over; the member may come back meanwhile.
// A plain Restart to update accepts no loss of files: one attached while its installer starts
// stops that installer at take-over, and the updater asks, as the click would have; only Restart on
// the question closes the app with files held.
test("a file attached while a click's installer starts stops it and asks, and the question's Restart closes the app", async () => {
  const github = gitHub([stable], stable);
  const { updater, installed, quits, stops, takeOver, status, consent } =
    startUpdater(github, { starts: ["waits", "waits"] });
  await expect.poll(status).toEqual({ state: "ready", version: "2027.1.2" });
  consent("2027.1.2");
  await expect.poll(() => installed).toHaveLength(1);
  updater.setFilesHeld(true);
  takeOver();
  await expect.poll(() => stops).toHaveLength(1);
  expect(quits).toEqual([]);
  expect(status()).toEqual({ state: "asking", version: "2027.1.2" });
  expect(
    JSON.parse(readFileSync(join(home, "updates.json"), "utf8")).unresolved,
  ).toEqual([]);
  consent("2027.1.2");
  await expect.poll(() => installed).toHaveLength(2);
  takeOver();
  await expect.poll(() => quits).toEqual(["quit"]);
});

test("an automatic install whose member came back while its installer started stops that installer and waits again, the app left open", async () => {
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 10 * 60 };
  const github = gitHub([stable], stable);
  const { updater, installed, quits, stops, takeOver, status } = startUpdater(
    github,
    { idle, starts: ["waits"] },
  );
  await expect.poll(() => installed).toHaveLength(1);
  idle.seconds = 0;
  takeOver();
  await expect.poll(() => stops).toHaveLength(1);
  expect(quits).toEqual([]);
  expect(status()).toEqual({ state: "ready", version: "2027.1.2" });
  expect(updater.state().status).toMatchObject({ installsWhenAway: true });
  expect(
    JSON.parse(readFileSync(join(home, "updates.json"), "utf8")).unresolved,
  ).toEqual([]);
});

test("a clicked install closes the app once its installer takes over, whoever is at the computer", async () => {
  const github = gitHub([stable], stable);
  const { settled, consent, installed, quits, stops, takeOver } = startUpdater(
    github,
    { starts: ["waits"] },
  );
  await settled();
  consent("2027.1.2");
  await expect.poll(() => installed).toHaveLength(1);
  expect(quits).toEqual([]);
  takeOver();
  await expect.poll(() => quits).toEqual(["quit"]);
  expect(stops).toEqual([]);
});

// A failed take-back write leaves the version recorded, as every record write that fails does
// (docs/releasing.md, rule 7): the app then shows it as on offer, for the member, not as waiting.
test("an automatic install taken back whose record cannot be written stays recorded, and waits for the member", async () => {
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 10 * 60 };
  const github = gitHub([stable], stable);
  const { updater, installed, quits, stops, takeOver, status } = startUpdater(
    github,
    { idle, starts: ["waits"] },
  );
  await expect.poll(() => installed).toHaveLength(1);
  mkdirSync(join(home, "updates.json.tmp"));
  idle.seconds = 0;
  takeOver();
  await expect.poll(() => stops).toHaveLength(1);
  expect(quits).toEqual([]);
  expect(status()).toEqual({ state: "ready", version: "2027.1.2" });
  expect(updater.state().status).toMatchObject({ installsWhenAway: false });
  expect(
    JSON.parse(readFileSync(join(home, "updates.json"), "utf8")).unresolved,
  ).toEqual(["2027.1.2"]);
});

/** An installed copy in `home/Programs/<name>`, complete (with its mark) or not, and what runs it. */
function installedCopy(name: string, complete: boolean): string {
  const folder = join(home, "Programs", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "YourTerms.exe"), "");
  if (complete) writeFileSync(join(folder, "Uninstall YourTerms.exe"), "");
  return join(folder, "YourTerms.exe");
}

// installer.nsi keeps the version it replaced until the new one runs, the one proof that it starts.
test("a start from the complete install removes the version it replaced, mark first, and says so in the record", async () => {
  installedCopy("YourTerms", true);
  installedCopy("YourTerms.old", true);
  const { settled } = startUpdater(gitHub([stable], stable));
  await settled();
  expect(existsSync(join(home, "Programs", "YourTerms.old"))).toBe(false);
  expect(readFileSync(join(home, "Updates", "update.log"), "utf8")).toMatch(
    /Z app 2027\.1\.1: removed the version it replaced\r\n$/,
  );
});

describe("removing the version the installer replaced", () => {
  const install = () => join(home, "Programs", "YourTerms");
  test.each([
    ["the install it runs from is not complete", "YourTerms", false],
    ["it runs from the replaced version itself", "YourTerms.old", true],
    ["it runs from a copy elsewhere", "Copied", true],
  ])("leaves every folder when %s", async (_, from, complete) => {
    const exe = installedCopy(from, complete);
    if (from !== "YourTerms") installedCopy("YourTerms", true);
    installedCopy("YourTerms.old", true);
    installedCopy(`${from}.old`, true);
    expect(await removeReplaced(exe, install(), nodeFs)).toBe(null);
    for (const folder of ["YourTerms.old", `${from}.old`])
      expect(
        existsSync(join(home, "Programs", folder, "Uninstall YourTerms.exe")),
      ).toBe(true);
  });

  test("removes nothing when the replaced version's mark cannot go first", async () => {
    const exe = installedCopy("YourTerms", true);
    installedCopy("YourTerms.old", true);
    const held = Object.assign(new Error("held"), { code: "EBUSY" });
    await expect(
      removeReplaced(exe, install(), {
        ...nodeFs,
        unlinkSync: () => {
          throw held;
        },
      }),
    ).rejects.toBe(held);
    expect(
      existsSync(join(home, "Programs", "YourTerms.old", "YourTerms.exe")),
    ).toBe(true);
  });
});

// A record that cannot be written where the clean-up writes still ends the clean-up, so checks go on.
test("a start whose clean-up cannot write its record still checks", async () => {
  installedCopy("YourTerms", true);
  installedCopy("YourTerms.old", true);
  writeFileSync(join(home, "Updates"), "");
  const github = gitHub([stable], stable);
  startUpdater(github);
  await expect.poll(() => github.requests).toContain("latest");
});

// The stand-in installers are shell scripts, which Windows does not run as an .exe. Each says it
// took over as installer.nsi does, with a file named for its attempt beside it, and then waits.
const ATTEMPT =
  'for arg; do case "$arg" in --attempt=*) id=$(echo "$arg" | cut -d= -f2);; esac; done\ncd "$(dirname "$0")"\n';
const TAKES_OVER = `#!/bin/sh\n${ATTEMPT}touch "$id.taken"\nexec sleep 30\n`;

describe.skipIf(process.platform === "win32")(
  "the installer's hand-off",
  () => {
    const handover = () => join(home, "Updates", "handover");
    const installer = (version: string, script: string) => {
      mkdirSync(handover(), { recursive: true });
      const file = join(handover(), `YourTerms-Setup-${version}-x64.exe`);
      writeFileSync(file, script, { mode: 0o755 });
      return file;
    };
    const record = () =>
      readFileSync(join(home, "Updates", "update.log"), "utf8")
        .split("\r\n")
        .filter(Boolean)
        .map((line) => line.replace(/^\S+ \S+Z app: attempt \w+: /, ""));
    /** Waits, in real time, for the stand-in to create `name` in the handover folder. */
    const created = async (name: string) => {
      while (!existsSync(join(handover(), name)))
        await new Promise((resolve) => setTimeout(resolve, 10));
    };
    afterEach(() => {
      vi.useRealTimers();
    });

    test("takes over only on this attempt's own word, while its installer runs, and names no path or argument value", async () => {
      const argv = process.argv;
      process.argv = [...argv, "//example/share/file", "--host=example:4711"];
      try {
        const stop = await runInstaller(installer("2027.1.2", TAKES_OVER));
        stop();
      } finally {
        process.argv = argv;
      }
      const args = argv
        .slice(1)
        .map((arg) =>
          /^--?[A-Za-z]/.test(arg) ? arg.split("=")[0] : "<argument>",
        );
      expect(record()).toEqual([
        `starting YourTerms-Setup-2027.1.2-x64.exe /S --attempt --updated ${args.join(" ")} <argument> --host`,
        "the installer took over",
        "stopped the waiting installer",
      ]);
      expect(record().join("\n")).not.toContain(home);
    });

    // 2026.12.1's helper started and ended at once without running a line, and the app quit; the
    // first round of this hand-off took any line in the record as the installer's word.
    test.each([
      ["ends at once", "#!/bin/sh\nexit 0\n", "exit code 0"],
      [
        "writes to the record and ends without taking over",
        '#!/bin/sh\nprintf "installer: gave up\\r\\n" >> "$(dirname "$0")/../update.log"\nexit 2\n',
        "exit code 2",
      ],
    ])(
      "an installer that %s leaves the app open, with one line saying so",
      async (_, script, code) => {
        await expect(
          runInstaller(installer("2027.1.2", script)),
        ).rejects.toThrow(`the installer ended, ${code}, before it took over`);
        expect(
          record().filter((line) => line.endsWith("staying open")),
        ).toEqual([
          `the installer ended, ${code}, before it took over; staying open`,
        ]);
      },
    );

    // The app looks while this installer still runs, with another attempt's word beside it.
    test("another attempt's word does not count, while this attempt's installer runs", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const later = runInstaller(
        installer(
          "2027.1.3",
          `#!/bin/sh\n${ATTEMPT}touch earlier.taken ready\nwhile [ ! -e go ]; do sleep 0.01; done\nexit 2\n`,
        ),
      );
      await created("ready");
      vi.advanceTimersByTime(100);
      writeFileSync(join(handover(), "go"), "");
      await expect(later).rejects.toThrow("exit code 2, before it took over");
    });

    // The installer withdraws its word before it gives up and starts the earlier version; the app
    // claims it before it closes. Whichever comes first wins, and the other then sees it.
    test("a word the app claimed cannot be withdrawn, and one withdrawn cannot be claimed", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const gives = `#!/bin/sh\n${ATTEMPT}touch "$id.taken" ready\nwhile [ ! -e go ]; do sleep 0.01; done\nif mv "$id.taken" withdrawn 2>/dev/null; then touch gaveup; exit 2; fi\ntouch stayed\nexec sleep 30\n`;
      const claimed = runInstaller(installer("2027.1.2", gives));
      await created("ready");
      vi.advanceTimersByTime(100);
      writeFileSync(join(handover(), "go"), "");
      const stop = await claimed;
      await created("stayed");
      expect(existsSync(join(handover(), "gaveup"))).toBe(false);
      stop();

      for (const file of ["ready", "go", "stayed"])
        rmSync(join(handover(), file));
      const withdrawn = runInstaller(installer("2027.1.3", gives)).then(
        () => "claimed",
        (error: Error) => error.message,
      );
      await created("ready");
      writeFileSync(join(handover(), "go"), "");
      await created("gaveup");
      vi.advanceTimersByTime(100);
      expect(await withdrawn).toBe(
        "the installer ended, exit code 2, before it took over",
      );
    });

    // The installer could only start the app again with them cut, on another profile.
    test("arguments longer than the installer can keep leave the app open, and start nothing", async () => {
      const argv = process.argv;
      process.argv = [...argv, `--long=${"x".repeat(900)}`];
      try {
        await expect(
          runInstaller(installer("2027.1.2", "#!/bin/sh\ntouch started\n")),
        ).rejects.toThrow("the app's arguments are too long to hand over");
      } finally {
        process.argv = argv;
      }
      expect(existsSync(join(handover(), "started"))).toBe(false);
    });

    test("an installer that cannot start leaves the app open, and the record names the error's code, not the path", async () => {
      mkdirSync(handover(), { recursive: true });
      await expect(
        runInstaller(join(handover(), "YourTerms-Setup-2027.1.2-x64.exe")),
      ).rejects.toThrow("could not start the installer (ENOENT)");
      expect(record().at(-1)).toBe(
        "could not start the installer (ENOENT); staying open",
      );
      expect(record().join("\n")).not.toContain(home);
    });
  },
);

test("a launch that fails after the next check was due checks once at once, then at the usual pace", async () => {
  fakeTime();
  const github = gitHub([stable], stable);
  const { consent, settled, status, failLaunch } = startUpdater(github, {
    starts: ["hangs"],
  });
  const checks = () =>
    github.requests.filter((name) => name === "latest").length;
  await settled();
  consent("2027.1.2");
  await expect.poll(status).toMatchObject({ state: "installing" });
  vi.advanceTimersByTime(5 * 60 * 60 * 1000);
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
    installerOf("2027.2.1"),
  ]);
});

test("a download that stops sending fails after a minute without bytes, and Try again downloads it", async () => {
  fakeTime();
  const github = gitHub([stable], stable);
  github.broken.set(installerOf("2027.1.2"), "stall");
  const { consent, status, installed } = startUpdater(github);
  // Its first bytes came.
  // Its first bytes came.
  await expect.poll(status).toMatchObject({ percent: 23 });
  vi.advanceTimersByTime(60_000);
  await expect.poll(status).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "download",
  });

  github.broken.delete(installerOf("2027.1.2"));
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
  expect(installed).toEqual(["installer of 2027.1.2"]);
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
    expect(downloaded()).toEqual([installerOf("2027.1.2")]);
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
      github.downloads.filter((name) => name === installerOf("2027.1.2")),
    ).toHaveLength(1);
    expect(JSON.parse(readFileSync(settings, "utf8")).unresolved).toEqual([
      "2027.1.2",
    ]);
  },
);

test("a handover whose version cannot be written to the profile starts no installer, and says so", async () => {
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

test("the profile holds the version, and every version recorded before it, when the installer starts", async () => {
  choose({ channel: "stable", automatic: true, unresolved: ["2027.2.1"] });
  const { recorded } = startUpdater(gitHub([stable], stable), {
    idle: { seconds: 10 * 60 },
  });
  await expect.poll(() => recorded).toEqual([["2027.2.1", "2027.1.2"]]);
});

// The installer takes over, the install does not end with the new version, and the member tries again.
test("each new try of a version replaces its earlier installer, so one installer per version stays on disk", async () => {
  const github = gitHub([stable], stable);
  const first = startUpdater(github);
  await first.settled();
  first.consent("2027.1.2");
  await expect.poll(() => first.installed).toHaveLength(1);

  const second = startUpdater(github);
  expect(await second.settled()).toMatchObject({ reason: "unfinished" });
  second.consent("2027.1.2");
  expect(await second.settled()).toMatchObject({ state: "ready" });
  second.consent("2027.1.2");
  await expect.poll(() => second.installed).toHaveLength(1);

  const third = startUpdater(github);
  await third.settled();
  third.consent("2027.1.2");
  expect(await third.settled()).toMatchObject({ state: "ready" });
  third.consent("2027.1.2");
  await expect.poll(() => third.installed).toHaveLength(1);
  expect(downloaded()).toEqual([installerOf("2027.1.2")]);
});

test("a release whose signed list names its installer but which lacks the file is not offered", async () => {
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

// A slow disk delays the removal of a failed launch's folder past the next try's handover.
test("a failed launch's delayed cleanup leaves alone the installer a later try handed over", async () => {
  const { installed, settled, consent, status } = startUpdater(
    gitHub([stable], stable),
    { starts: ["fails", "starts"] },
  );
  await settled();
  let release = () => {};
  removals.held = new Promise((resolve) => {
    release = resolve;
  });
  consent("2027.1.2");
  await expect.poll(status).toMatchObject({ reason: "install" });
  consent("2027.1.2");
  await expect.poll(status).toMatchObject({ state: "ready" });
  consent("2027.1.2");
  await expect.poll(() => installed).toHaveLength(1);
  release();
  // The removals held, then any the updater chains after them.
  await Promise.all(removals.pending);
  await flush();
  await Promise.all(removals.pending);
  expect(downloaded()).toEqual([installerOf("2027.1.2")]);
});

test("a try whose download fails leaves no earlier installer of that version on disk", async () => {
  const github = gitHub([stable], stable);
  const first = startUpdater(github);
  await first.settled();
  first.consent("2027.1.2");
  await expect.poll(() => first.installed).toHaveLength(1);

  github.broken.set(installerOf("2027.1.2"), "503");
  const reopened = startUpdater(github);
  await reopened.settled();
  reopened.consent("2027.1.2");
  await expect.poll(reopened.status).toMatchObject({ reason: "download" });
  await expect.poll(downloaded).toEqual([]);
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

// The Mac takes the same steps with its own file of the release, which its download unpacks and
// checks before it ends ready (mac-update.ts does that); the installer gets both.
test("on macOS the update is the app's zip, unpacked and checked before it is ready, and handed over with what was unpacked", async () => {
  const github = gitHub([stable], stable);
  const prepared: string[] = [];
  const { installed, handed, settled, consent } = startUpdater(github, {
    platform: "darwin",
    prepare: async (zip, version) => {
      prepared.push(`${readFileSync(zip, "utf8")} as ${version}`);
      mkdirSync(`${zip}.unpacked/YourTerms.app`, { recursive: true });
    },
  });
  expect(await settled()).toEqual({ state: "ready", version: "2027.1.2" });
  expect(prepared).toEqual(["zip of 2027.1.2 as 2027.1.2"]);
  consent("2027.1.2");
  await expect.poll(() => installed).toEqual(["zip of 2027.1.2"]);
  expect(handed).toEqual([true]);
  expect(github.requests).toEqual([
    "latest",
    "SHA256SUMS",
    "YourTerms-2027.1.2-mac-arm64.zip",
  ]);
});

test("on macOS a download whose app does not pass its checks fails as a mismatch, and no restart is offered", async () => {
  const { settled, installed } = startUpdater(gitHub([stable], stable), {
    platform: "darwin",
    prepare: async () => {
      throw new Error("codesign: a sealed resource is missing or invalid");
    },
  });
  expect(await settled()).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "verify",
  });
  expect(installed).toEqual([]);
  expect(downloaded()).toEqual([]);
});
