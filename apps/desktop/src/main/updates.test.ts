import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELEASE_SIGNATURE_NAMESPACE } from "@yourterms/protocol/release";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { createUpdater } from "./updates.ts";

// Throwaway release keys, made and used by OpenSSH's ssh-keygen as the release is signed.
const keys = mkdtempSync(join(tmpdir(), "updates-keys-"));
afterAll(() => rmSync(keys, { recursive: true }));

function newKey(name: string): string {
  const file = join(keys, name);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file]);
  return readFileSync(`${file}.pub`, "utf8");
}

function sign(key: string, sums: string): string {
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
    RELEASE_SIGNATURE_NAMESPACE,
    file,
  ]);
  return readFileSync(`${file}.sig`, "utf8");
}

const releaseKey = newKey("release");
newKey("other");

const sha256 = (bytes: string) =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * A release as GitHub's REST API lists it (the fields the updater reads), with its files: the
 * installer, and the signed list of SHA-256 sums the release skill publishes beside it, which lists
 * `listed`'s sum for the installer and is signed by `signer`.
 */
function release(
  version: string,
  {
    prerelease = false,
    listed = `installer of ${version}`,
    signer = "release",
  } = {},
) {
  const installer = `installer of ${version}`;
  const name = `YourTerms-Setup-${version}-x64.exe`;
  const sums = `${sha256(listed)}  ${name}\n`;
  const files: Record<string, string> = {
    [name]: installer,
    SHA256SUMS: sums,
    "SHA256SUMS.sig": sign(signer, sums),
  };
  const base = `https://github.com/yourterms/yourterms/releases/download/v${version}`;
  return {
    json: {
      tag_name: `v${version}`,
      draft: false,
      prerelease,
      assets: Object.keys(files).map((file) => ({
        name: file,
        browser_download_url: `${base}/${file}`,
      })),
    },
    files: new Map(Object.entries(files).map(([f, b]) => [`${base}/${f}`, b])),
  };
}

/**
 * GitHub for the updater: `releases`, newest first as the API lists them, and the one it marks
 * latest. It records the files downloaded.
 */
function gitHub(
  releases: ReturnType<typeof release>[],
  latest: ReturnType<typeof release> | null,
) {
  const api = "https://api.github.com/repos/yourterms/yourterms/releases";
  const downloads: string[] = [];
  async function fetch(url: string): Promise<Response> {
    if (url === `${api}/latest`)
      return latest
        ? Response.json(latest.json)
        : new Response("Not Found", { status: 404 });
    if (url === `${api}?per_page=30`)
      return Response.json(releases.map((each) => each.json));
    const file = releases.map((each) => each.files.get(url)).find(Boolean);
    if (file === undefined) return new Response("Not Found", { status: 404 });
    downloads.push(url.slice(url.lastIndexOf("/") + 1));
    return new Response(file);
  }
  return { fetch, downloads };
}

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "updates-"));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

function startUpdater(
  github: ReturnType<typeof gitHub>,
  { version = "2027.1.1", idle = { seconds: 0 } } = {},
) {
  const installed: string[] = [];
  const updater = createUpdater({
    version,
    supported: true,
    settingsFile: join(home, "updates.json"),
    folder: join(home, "Updates"),
    publicKey: releaseKey,
    fetch: github.fetch,
    idleSeconds: () => idle.seconds,
    install: (file) => installed.push(readFileSync(file, "utf8")),
    onChange: () => {},
  });
  const status = () => updater.state().status;
  return { updater, installed, status };
}

const stable = release("2027.1.2");
const pre = release("2027.2.1", { prerelease: true });

// Stable takes only the release GitHub marks latest, Latest every release; neither goes back to an
// older version, as after switching from Latest to Stable, and versions compare as numbers.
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
  {
    on: "a checkout's 0.0.0 on Stable",
    channel: "stable",
    version: "0.0.0",
    expected: { state: "available", version: "2027.1.2" },
  },
] as const)(
  "$on is offered $expected.state $expected.version",
  async ({ channel, version, expected }) => {
    writeFileSync(
      join(home, "updates.json"),
      JSON.stringify({ channel, automatic: false }),
    );
    const { updater, status } = startUpdater(gitHub([pre, stable], stable), {
      version,
    });
    updater.check();
    await expect.poll(status).toEqual(expected);
  },
);

test("Latest compares versions as numbers, so October's release is newer than September's", async () => {
  writeFileSync(join(home, "updates.json"), '{"channel":"latest"}');
  const github = gitHub(
    [release("2027.9.3"), release("2027.10.1"), release("2027.9.12")],
    null,
  );
  const { updater, status } = startUpdater(github);
  updater.check();
  await expect
    .poll(status)
    .toEqual({ state: "available", version: "2027.10.1" });
});

test("a new version downloads and installs only after the member's consent, and never while an agent is working", async () => {
  const github = gitHub([stable], stable);
  const { updater, installed, status } = startUpdater(github);
  updater.check();
  await expect
    .poll(status)
    .toEqual({ state: "available", version: "2027.1.2" });
  expect(github.downloads).toEqual([]);

  updater.setBusy(true);
  updater.install();
  await expect
    .poll(status)
    .toEqual({ state: "waiting", version: "2027.1.2", whenAway: false });
  expect(installed).toEqual([]);

  updater.setBusy(false);
  expect(status()).toEqual({ state: "installing", version: "2027.1.2" });
  expect(installed).toEqual(["installer of 2027.1.2"]);
});

test("automatic updates install without asking, once no agent works and the member has been away 10 minutes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  writeFileSync(
    join(home, "updates.json"),
    '{"channel":"stable","automatic":true}',
  );
  const idle = { seconds: 0 };
  const { updater, installed, status } = startUpdater(
    gitHub([stable], stable),
    { idle },
  );
  updater.setBusy(false);
  updater.check();
  await expect
    .poll(status)
    .toEqual({ state: "waiting", version: "2027.1.2", whenAway: true });

  idle.seconds = 9 * 60;
  vi.advanceTimersByTime(60_000);
  expect(installed).toEqual([]);
  idle.seconds = 10 * 60;
  vi.advanceTimersByTime(60_000);
  expect(installed).toEqual(["installer of 2027.1.2"]);
});

test("Automatic updates turned off while a version waits for the member to be away leaves it to their consent", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  writeFileSync(
    join(home, "updates.json"),
    '{"channel":"stable","automatic":true}',
  );
  const idle = { seconds: 0 };
  const { updater, installed, status } = startUpdater(
    gitHub([stable], stable),
    { idle },
  );
  updater.setBusy(false);
  updater.check();
  await expect
    .poll(status)
    .toEqual({ state: "waiting", version: "2027.1.2", whenAway: true });

  updater.setAutomatic(false);
  idle.seconds = 60 * 60;
  vi.advanceTimersByTime(60_000);
  expect(installed).toEqual([]);
  updater.install();
  expect(installed).toEqual(["installer of 2027.1.2"]);
});

// The acceptance test: a release whose installer, list or signature is not what our release key
// signed is never installed, and its download is deleted.
test.each([
  {
    release: "whose installer was swapped after signing",
    tampered: release("2027.1.2", { listed: "the installer that was signed" }),
  },
  {
    release: "signed by another key",
    tampered: release("2027.1.2", { signer: "other" }),
  },
])("a release $release is refused", async ({ tampered }) => {
  const { updater, installed, status } = startUpdater(
    gitHub([tampered], tampered),
  );
  updater.setBusy(false);
  updater.check();
  await expect
    .poll(status)
    .toEqual({ state: "available", version: "2027.1.2" });
  updater.install();
  await expect
    .poll(status)
    .toEqual({ state: "failed", version: "2027.1.2", reason: "verify" });
  expect(installed).toEqual([]);
  expect(
    existsSync(join(home, "Updates", "YourTerms-Setup-2027.1.2-x64.exe")),
  ).toBe(false);
  expect(
    existsSync(join(home, "Updates", "YourTerms-Setup-2027.1.2-x64.exe.part")),
  ).toBe(false);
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
