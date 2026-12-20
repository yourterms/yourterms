import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { createUpdater, isRelease } from "./updates.ts";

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
      assets: Object.keys(files).map((file) => ({
        name: file,
        browser_download_url: `${base}/${file}`,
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
    broken: new Map<string, "503" | "cut">(),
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
    async fetch(url: string): Promise<Response> {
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
      const cut = github.broken.get(name) === "cut";
      return new Response(body(file, cut, github.beforeEnd.get(name)));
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
 * A file's bytes as a stream: cut off after its first bytes, or whole, with `beforeEnd` run once
 * the reader has taken them and before the stream ends.
 */
function body(
  text: string,
  cut: boolean,
  beforeEnd = () => {},
): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (cut) {
        controller.enqueue(bytes.slice(0, 5));
        controller.error(new Error("ECONNRESET"));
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
  vi.useRealTimers();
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

/** Lets every reaction already queued run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * An updater on GitHub `github`; `installed` records each installer handed over, the moment it is.
 * `unpacking`, when set, runs once as the install step works, as macOS's unpacks and checks the
 * app, before it asks whether the member may still be restarted.
 */
function startUpdater(
  github: ReturnType<typeof gitHub>,
  {
    version = "2027.1.1",
    idle = { seconds: 0 },
    folder = join(home, "Updates"),
    settingsFile = join(home, "updates.json"),
    starts = [] as ("starts" | "fails")[],
    platform = "win32" as "win32" | "darwin",
    notStarted = null as string | null,
    unpacking = null as (() => void) | null,
  } = {},
) {
  let whileUnpacking = unpacking;
  const installed: string[] = [];
  const told: Updates[] = [];
  const updater = createUpdater({
    version,
    platform,
    supported: true,
    notStarted,
    settingsFile,
    folder,
    fetch: github.fetch,
    idleSeconds: () => idle.seconds,
    install: async (file, _version, stillAllowed) => {
      if (starts.shift() === "fails")
        throw new Error("spawn powershell.exe ENOENT");
      if (whileUnpacking) {
        await flush();
        whileUnpacking();
        whileUnpacking = null;
        if (!stillAllowed()) return "held";
      }
      installed.push(readFileSync(file, "utf8"));
      return undefined;
    },
    onChange: (updates) => told.push(updates),
  });
  const status = () => updater.state().status;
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
  return { updater, installed, status, settled, told };
}

/** The files under the download folder, by name, in every offer's folder. */
function downloaded(): string[] {
  const folder = join(home, "Updates");
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((each) => each.isFile())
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
    expected: { state: "available", version: "2027.1.2" },
  },
  {
    on: "a Latest app",
    channel: "latest",
    version: "2027.1.1",
    expected: { state: "available", version: "2027.2.1" },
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
  "$on is offered $expected.state $expected.version",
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
  expect(await settled()).toEqual({ state: "available", version: "2027.10.1" });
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
      offered
        ? { state: "available", version: "2027.3.1" }
        : { state: "current" },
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
    vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearTimeout"] });
    choose({ channel });
    const github = gitHub([pre, stable], stable);
    const { updater, settled } = startUpdater(github, { version: "2027.2.1" });
    const checks = () =>
      github.requests.filter((name) => name === "latest" || name === "list")
        .length;
    await updater.start();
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
  vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearTimeout"] });
  const github = gitHub([pre, stable], stable);
  const { updater, settled } = startUpdater(github, { version: "2027.2.1" });
  const checks = () =>
    github.requests.filter((name) => name === "latest" || name === "list")
      .length;
  await updater.start();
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
  expect(await settled()).toEqual({ state: "available", version: "2027.2.1" });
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

// A Mac app that cannot replace itself from where it runs ("location") offers nothing either.
test.each([false, "location"] as const)(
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
      fetch,
      idleSeconds: () => 0,
      install: async () => {},
      onChange: () => {},
    });
    await updater.start();
    updater.check();
    expect(fetch).not.toHaveBeenCalled();
    expect(downloaded()).toEqual(["kept"]);
  },
);

// The agent host is not asked: an app restart stops nothing it runs (shell.e2e.ts shows a reply
// streaming through one), so the member's consent restarts the app at once.
test("a new version downloads only after the member's consent, and then installs at once", async () => {
  const github = gitHub([stable], stable);
  const { updater, installed, settled, told } = startUpdater(github);
  updater.check();
  expect(await settled()).toEqual({ state: "available", version: "2027.1.2" });
  // The signed list only, which decides whether the release is offered at all.
  expect(github.downloads).toEqual(["SHA256SUMS"]);
  expect(installed).toEqual([]);

  updater.install("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
  expect(updater.state().status).toEqual({
    state: "installing",
    version: "2027.1.2",
  });
  // Consent goes from downloading straight to installing, never through the automatic wait.
  expect(told.map(({ status }) => status.state)).not.toContain("waiting");
  // After consent only the installer, compared with the list the check read.
  expect(github.requests).toEqual([
    "latest",
    "SHA256SUMS",
    installerOf("2027.1.2"),
  ]);
});

test("automatic updates install without asking the member, once they have been away 10 minutes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearTimeout"] });
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 0 };
  const { updater, installed, settled } = startUpdater(
    gitHub([stable], stable),
    { idle },
  );
  await updater.start();
  expect(await settled()).toEqual({ state: "waiting", version: "2027.1.2" });

  idle.seconds = 10 * 60 - 1;
  vi.advanceTimersByTime(30_000);
  expect(installed).toEqual([]);
  idle.seconds = 10 * 60;
  vi.advanceTimersByTime(30_000);
  expect(installed).toEqual(["installer of 2027.1.2"]);
});

// A restart loses the files attached to drafts, which only the window holds: an automatic update
// waits while a draft holds some, and Update now, the member's own choice, does not.
test("an automatic update holds while a draft has files attached, and installs once it has none", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearTimeout"] });
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 0 };
  const { updater, installed, settled } = startUpdater(
    gitHub([stable], stable),
    { idle },
  );
  updater.setFilesHeld(true);
  await updater.start();
  expect(await settled()).toEqual({ state: "waiting", version: "2027.1.2" });

  idle.seconds = 60 * 60;
  vi.advanceTimersByTime(30_000);
  expect(installed).toEqual([]);
  updater.setFilesHeld(false);
  expect(installed).toEqual(["installer of 2027.1.2"]);
});

test("Update now installs while a draft has files attached", async () => {
  const { updater, installed, settled } = startUpdater(
    gitHub([stable], stable),
  );
  updater.setFilesHeld(true);
  updater.check();
  await settled();
  updater.install("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

test("Automatic updates turned off while a version waits for the member to be away offers it again, held until consent", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearTimeout"] });
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 0 };
  const { updater, installed, settled } = startUpdater(
    gitHub([stable], stable),
    { idle },
  );
  await updater.start();
  expect(await settled()).toMatchObject({ state: "waiting" });

  updater.setAutomatic(false);
  expect(await settled()).toEqual({ state: "available", version: "2027.1.2" });
  idle.seconds = 60 * 60;
  vi.advanceTimersByTime(30_000);
  expect(installed).toEqual([]);
  updater.install("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

// With Automatic updates off, a download kept for consent must not stop the checks: a newer
// release replaces it.
test("a newer release found while a download waits for consent replaces it", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearTimeout"] });
  choose({ channel: "latest", automatic: true });
  const github = gitHub([stable], stable);
  const { updater, installed, settled } = startUpdater(github, {
    idle: { seconds: 0 },
  });
  await updater.start();
  expect(await settled()).toMatchObject({
    state: "waiting",
    version: "2027.1.2",
  });
  updater.setAutomatic(false);

  github.releases = [pre, stable];
  vi.advanceTimersByTime(4 * 60 * 60 * 1000);
  expect(await settled()).toEqual({ state: "available", version: "2027.2.1" });
  await expect.poll(downloaded).toEqual([]);
  updater.install("2027.2.1");
  await expect.poll(() => installed).toEqual(["installer of 2027.2.1"]);
});

// Consent is for the version the member saw: a download started for one offer never installs for
// the next, and a consent to a version no longer on offer does nothing.
test("a download of a release that a newer one replaced meanwhile installs nothing, and consent goes only to the version on offer", async () => {
  choose({ channel: "latest" });
  const github = gitHub([stable], stable);
  const { updater, installed, settled } = startUpdater(github);
  updater.check();
  expect(await settled()).toEqual({ state: "available", version: "2027.1.2" });

  const letGo = github.hold(installerOf("2027.1.2"));
  updater.install("2027.1.2");
  github.releases = [pre, stable];
  updater.check();
  await expect
    .poll(() => updater.state().status)
    .toEqual({ state: "available", version: "2027.2.1" });
  letGo();
  await expect.poll(() => github.downloads).toContain(installerOf("2027.1.2"));
  await expect.poll(downloaded).toEqual([]);
  expect(await settled()).toEqual({ state: "available", version: "2027.2.1" });

  updater.install("2027.1.2");
  await flush();
  expect(await settled()).toEqual({ state: "available", version: "2027.2.1" });
  expect(installed).toEqual([]);
  updater.install("2027.2.1");
  await expect.poll(() => installed).toEqual(["installer of 2027.2.1"]);
});

// Once the installer is handed over, PowerShell waits for the app to quit and then runs that file:
// a check that finishes meanwhile must not replace the offer or remove its folder.
test("a check that finishes after the installer was handed over changes nothing, and the installer stays", async () => {
  choose({ channel: "latest" });
  const github = gitHub([stable], stable);
  const { updater, installed, settled, status } = startUpdater(github);
  updater.check();
  await settled();

  const letGo = github.hold("list");
  github.releases = [pre, stable];
  updater.check();
  updater.install("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
  letGo();
  await settled();
  expect(status()).toEqual({ state: "installing", version: "2027.1.2" });
  expect(downloaded()).toEqual([installerOf("2027.1.2")]);
});

// From the moment a check learns of a newer release, the older offer never installs, whatever
// becomes of the newer one's signed list: neither one downloaded by Automatic updates and waiting for
// the member to be away, nor one the member consents to after the check.
test.each([
  {
    channel: "stable",
    newer: "its list cannot be read",
    older: "waits for the member to be away",
  },
  {
    channel: "stable",
    newer: "it lacks the founder's signature",
    older: "gets consent after the check",
  },
  {
    channel: "latest",
    newer: "its list cannot be read",
    older: "gets consent after the check",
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
    vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearTimeout"] });
    const waits = older === "waits for the member to be away";
    choose({ channel, automatic: waits });
    const idle = { seconds: 0 };
    const github = gitHub([stable], stable);
    const { updater, installed, settled } = startUpdater(github, { idle });
    await updater.start();
    expect(await settled()).toEqual(
      waits
        ? { state: "waiting", version: "2027.1.2" }
        : { state: "available", version: "2027.1.2" },
    );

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
    if (!waits) updater.install("2027.1.2");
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
  vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearTimeout"] });
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 0 };
  const github = gitHub([stable], stable);
  const { updater, installed, settled } = startUpdater(github, { idle });
  await updater.start();
  expect(await settled()).toMatchObject({
    state: "waiting",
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
  updater.install("2027.1.2");
  await flush();
  expect(installed).toEqual([]);
});

// A failed download is discarded, and Try again repeats the check of the release before it
// downloads again: it installs only what that check offers.
test("Try again after a download that did not match checks the release again first, and installs only what that check offers", async () => {
  const tampered = release("2027.1.2", {
    listed: "the installer that was signed",
    stable: "stable",
  });
  const github = gitHub([tampered], tampered);
  const { updater, installed, settled } = startUpdater(github);
  updater.check();
  await settled();
  updater.install("2027.1.2");
  expect(await settled()).toMatchObject({ state: "failed", reason: "verify" });

  const next = release("2027.3.1", { stable: "stable" });
  github.releases = [next, tampered];
  github.latest = next;
  const before = github.requests.length;
  updater.install("2027.1.2");
  expect(await settled()).toEqual({ state: "available", version: "2027.3.1" });
  expect(github.requests.slice(before)).toEqual(["latest", "SHA256SUMS"]);
  await flush();
  expect(installed).toEqual([]);
});

// The older offer becomes eligible while the newer release's signed list is still on its way: it
// was withdrawn the moment the newer release was found, so it does not install meanwhile.
test.each(["stable", "latest"] as const)(
  "on %s, an older download that becomes eligible while a newer release's list is on its way installs nothing",
  async (channel) => {
    vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearTimeout"] });
    choose({ channel, automatic: true });
    const idle = { seconds: 10 * 60 };
    const github = gitHub([stable], stable);
    const { updater, installed, settled } = startUpdater(github, { idle });
    updater.setFilesHeld(true);
    await updater.start();
    expect(await settled()).toEqual({ state: "waiting", version: "2027.1.2" });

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
  vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearTimeout"] });
  choose({ channel: "stable", automatic: true });
  const idle = { seconds: 10 * 60 };
  const github = gitHub([stable], stable);
  const { updater, installed, settled, status } = startUpdater(github, {
    idle,
  });
  updater.setFilesHeld(true);
  await updater.start();
  expect(await settled()).toEqual({ state: "waiting", version: "2027.1.2" });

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
  vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearTimeout"] });
  choose({ channel: "latest", automatic: true });
  const idle = { seconds: 10 * 60 };
  const { updater, installed, settled } = startUpdater(
    gitHub([pre, stable], stable),
    { idle },
  );
  idle.seconds = 0;
  await updater.start();
  expect(await settled()).toMatchObject({ version: "2027.2.1" });

  updater.setChannel("stable");
  expect(await settled()).toEqual({ state: "waiting", version: "2027.1.2" });
  expect(downloaded()).toEqual([installerOf("2027.1.2")]);
  idle.seconds = 10 * 60;
  vi.advanceTimersByTime(30_000);
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

test("the old channel's list, answering after the new one's, changes nothing", async () => {
  const github = gitHub([pre, stable], stable);
  const { updater, settled } = startUpdater(github);
  const letGo = github.hold("latest");
  updater.check();
  updater.setChannel("latest");
  expect(await settled()).toEqual({ state: "available", version: "2027.2.1" });

  letGo();
  await expect.poll(() => github.held.size).toBe(0);
  await flush();
  expect(await settled()).toEqual({ state: "available", version: "2027.2.1" });
});

test("after switching channels, a check that fails offers nothing of the old channel", async () => {
  choose({ channel: "latest" });
  const github = gitHub([pre, stable], stable);
  const { updater, installed, settled } = startUpdater(github);
  updater.check();
  expect(await settled()).toMatchObject({ version: "2027.2.1" });

  github.broken.set("latest", "503");
  updater.setChannel("stable");
  expect(await settled()).toEqual({
    state: "failed",
    version: null,
    reason: "check",
  });
  updater.install("2027.2.1");
  await flush();
  expect(await settled()).toMatchObject({ state: "failed", reason: "check" });
  expect(installed).toEqual([]);
});

test("a failed download stays shown when a later check fails too", async () => {
  const github = gitHub([stable], stable);
  github.broken.set(installerOf("2027.1.2"), "503");
  const { updater, settled } = startUpdater(github);
  updater.check();
  await settled();
  updater.install("2027.1.2");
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
  const { updater, settled } = startUpdater(github);
  updater.check();
  await settled();
  updater.install("2027.1.2");
  expect(await settled()).toMatchObject({
    state: "failed",
    reason: "download",
  });
  expect(downloaded()).toEqual([]);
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
  const { updater, installed, settled } = startUpdater(github);
  updater.check();
  await settled();
  updater.install("2027.1.2");
  expect(await settled()).toMatchObject({ state: "failed", reason: "verify" });
  chmodTree(join(home, "Updates"), 0o700);
  expect(downloaded()).not.toContain(installerOf("2027.1.2"));
  expect(installed).toEqual([]);
});

test("a download folder that cannot be made fails that download only, and the next one works", async () => {
  writeFileSync(join(home, "blocker"), "");
  const { updater, installed, settled } = startUpdater(
    gitHub([stable], stable),
    { folder: join(home, "blocker", "Updates") },
  );
  updater.check();
  await settled();
  updater.install("2027.1.2");
  expect(await settled()).toMatchObject({
    state: "failed",
    reason: "download",
  });

  rmSync(join(home, "blocker"));
  updater.install("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

test("an installer that cannot be started leaves the app open, saying so, and Try again installs", async () => {
  const { updater, installed, settled } = startUpdater(
    gitHub([stable], stable),
    { starts: ["fails", "starts"] },
  );
  updater.check();
  await settled();
  updater.install("2027.1.2");
  await expect.poll(settled).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "install",
  });
  expect(installed).toEqual([]);

  updater.install("2027.1.2");
  await expect.poll(() => installed).toEqual(["installer of 2027.1.2"]);
});

// The acceptance test: an installer that is not the one its signed list names is never
// installed, and its download is deleted.
test("a release whose installer was swapped after signing is refused", async () => {
  const tampered = release("2027.1.2", {
    listed: "the installer that was signed",
    stable: "stable",
  });
  const { updater, installed, settled } = startUpdater(
    gitHub([tampered], tampered),
  );
  updater.check();
  await settled();
  updater.install("2027.1.2");
  expect(await settled()).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "verify",
  });
  expect(installed).toEqual([]);
  expect(downloaded()).toEqual([]);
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

// The Mac app takes the same steps with its own file of the release (mac-update.ts installs it).
test("on macOS the update is the app's zip, checked against the signed list like the installer", async () => {
  const github = gitHub([stable], stable);
  const { updater, installed, settled } = startUpdater(github, {
    platform: "darwin",
  });
  updater.check();
  await settled();
  updater.install("2027.1.2");
  await expect.poll(() => installed).toEqual(["zip of 2027.1.2"]);
  expect(github.requests).toEqual([
    "latest",
    "SHA256SUMS",
    "YourTerms-2027.1.2-mac-arm64.zip",
  ]);
});

// The app that starts after an update is not always the version installed (mac-update.ts); the
// member then sees that update as failed, as one that could not install, with Try again.
test("an update that did not start shows as failed once its version is offered again, and Try again installs it", async () => {
  const { updater, installed, settled } = startUpdater(
    gitHub([stable], stable),
    { platform: "darwin", notStarted: "2027.1.2" },
  );
  updater.check();
  expect(await settled()).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "install",
  });

  updater.install("2027.1.2");
  await expect.poll(() => installed).toEqual(["zip of 2027.1.2"]);
});

// The member's absence and the files the window holds are checked once more right before the
// install step hands over, after the time it took to unpack and check the app.
test.each([
  {
    case: "comes back",
    meanwhile: (idle: { seconds: number }) => {
      idle.seconds = 0;
    },
  },
  {
    case: "attaches files",
    meanwhile: (
      _idle: { seconds: number },
      updater: ReturnType<typeof createUpdater>,
    ) => updater.setFilesHeld(true),
  },
])(
  "an automatic update whose member $case while it is being unpacked waits, and installs once they are away again",
  async ({ meanwhile }) => {
    choose({ channel: "stable", automatic: true });
    const idle = { seconds: 10 * 60 };
    const made: { updater?: ReturnType<typeof createUpdater> } = {};
    const { updater, installed, settled, told } = startUpdater(
      gitHub([stable], stable),
      {
        idle,
        platform: "darwin",
        unpacking: () => meanwhile(idle, made.updater as never),
      },
    );
    made.updater = updater;
    updater.check();
    await expect
      .poll(() => told.map(({ status }) => status.state).join())
      .toMatch(/installing.*waiting/);
    expect(await settled()).toEqual({ state: "waiting", version: "2027.1.2" });
    expect(installed).toEqual([]);

    idle.seconds = 10 * 60;
    updater.setFilesHeld(false);
    await expect.poll(() => installed).toEqual(["zip of 2027.1.2"]);
  },
);

// The comparison needs a check that read the signed list; one that could not keeps it for the next.
test("an update that did not start still shows as failed when the first check could not read the signed list", async () => {
  const github = gitHub([stable], stable);
  github.broken.set("SHA256SUMS", "503");
  const { updater, settled } = startUpdater(github, {
    platform: "darwin",
    notStarted: "2027.1.2",
  });
  updater.check();
  expect(await settled()).toEqual({
    state: "failed",
    version: null,
    reason: "check",
  });

  github.broken.delete("SHA256SUMS");
  updater.check();
  expect(await settled()).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "install",
  });
});

// Automatic updates never retry a failed install, so a version that did not start is not
// downloaded and installed again at every check.
test("with automatic updates on, an update that did not start waits for Try again", async () => {
  choose({ channel: "stable", automatic: true });
  const github = gitHub([stable], stable);
  const { updater, installed, settled } = startUpdater(github, {
    platform: "darwin",
    notStarted: "2027.1.2",
    idle: { seconds: 10 * 60 },
  });
  updater.check();
  expect(await settled()).toEqual({
    state: "failed",
    version: "2027.1.2",
    reason: "install",
  });
  updater.check();
  await settled();
  expect(github.downloads).not.toContain("YourTerms-2027.1.2-mac-arm64.zip");
  expect(installed).toEqual([]);

  updater.install("2027.1.2");
  await expect.poll(() => installed).toEqual(["zip of 2027.1.2"]);
});
