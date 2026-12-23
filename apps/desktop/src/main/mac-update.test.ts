import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { mac, macUnsupported } from "./mac-update.ts";
import { CannotUpdate, type Checked, Mismatch } from "./updates.ts";

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mac-update-"));
});
afterEach(() => {
  // A test may leave a folder read-only, which would keep its files from being removed.
  for (const folder of [
    home,
    ...readdirSync(home).map((each) => join(home, each)),
    ...readdirSync(home).flatMap((each) =>
      existsSync(join(home, each, "YourTerms.app"))
        ? [join(home, each, "YourTerms.app")]
        : [],
    ),
  ])
    chmodSync(folder, 0o700);
  rmSync(home, { recursive: true, force: true });
});

// What Squirrel.Mac is offered: the zip this app checked, by an address only the feed names.
test("the feed offers the checked zip with its SHA-256 and size, and nothing else", async () => {
  const zip = join(home, "YourTerms-2027.1.2-mac-arm64.zip");
  const bytes = "the checked zip of 2027.1.2";
  writeFileSync(zip, bytes);
  const platform = mac(app("Applications"));
  expect(platform.files("2027.1.2")).toEqual([
    "YourTerms-2027.1.2-mac-arm64.zip",
  ]);
  const folder = join(home, "feed");
  mkdirSync(folder);
  const feed = await platform.feed([checked(zip, bytes)], folder);
  try {
    const entry = new URL(feed.url);
    expect(entry.hostname).toBe("127.0.0.1");
    const answer = await fetch(feed.url);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    const json = (await answer.json()) as {
      url: string;
      sha256: string;
      size: number;
    };
    expect(json).toEqual({
      url: expect.stringMatching(
        /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}\.zip$/,
      ),
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    });
    expect(await (await fetch(json.url)).text()).toBe(bytes);
    // Any other address, or method, is refused.
    expect((await fetch(`${entry.origin}/`)).status).toBe(404);
    expect((await fetch(`${entry.origin}${entry.pathname}x`)).status).toBe(404);
    expect((await fetch(json.url, { method: "POST" })).status).toBe(404);
  } finally {
    await feed.close();
  }
  await expect(fetch(feed.url)).rejects.toThrow();
  expect(existsSync(folder)).toBe(false);
});

// The saved zip can change after its check: the feed offers only what the signed list names.
test("no feed is made for a saved zip that is no longer what the signed list says", async () => {
  const zip = join(home, "YourTerms-2027.1.2-mac-arm64.zip");
  const signedZip = checked(zip, "the checked zip of 2027.1.2");
  writeFileSync(zip, "the zip changed after its check");
  const folder = join(home, "feed");
  mkdirSync(folder);
  const made = mac(app("Applications")).feed([signedZip], folder);
  await expect(made).rejects.toBeInstanceOf(Mismatch);
  expect(existsSync(folder)).toBe(false);
});

// Write access can go while the app runs; Squirrel.Mac would then ask for an administrator. Not
// on Windows, where a folder's mode does not deny writing to it.
const denies = process.platform !== "win32";
test.runIf(denies)(
  "no feed is made for an app this account can no longer write",
  async () => {
    const zip = join(home, "YourTerms-2027.1.2-mac-arm64.zip");
    const bundle = app("Applications");
    const signedZip = checked(zip, "the checked zip of 2027.1.2");
    chmodSync(join(home, "Applications"), 0o500);
    const folder = join(home, "feed");
    mkdirSync(folder);
    const made = mac(bundle).feed([signedZip], folder);
    await expect(made).rejects.toBeInstanceOf(CannotUpdate);
    await expect(made).rejects.toMatchObject({ reason: "notWritable" });
    expect(existsSync(folder)).toBe(false);
  },
);

/** Writes `bytes` to `file` as the app's download, with the sum and size the signed list gives. */
function checked(file: string, bytes: string): Checked {
  writeFileSync(file, bytes);
  return {
    path: file,
    sum: createHash("sha256").update(bytes).digest("hex"),
    size: Buffer.byteLength(bytes),
  };
}

/** An empty `YourTerms.app` in `folder` under the test's home. */
function app(folder: string): string {
  const bundle = join(home, folder, "YourTerms.app");
  mkdirSync(bundle, { recursive: true });
  return bundle;
}

const signed =
  "Executable=…\nAuthority=Developer ID Application: A (TEAMID1234)\nTeamIdentifier=TEAMID1234\n";
const adHoc = "Executable=…\nSignature=adhoc\nTeamIdentifier=not set\n";

// Squirrel.Mac takes only an update that meets the running app's designated requirement, which
// for an ad hoc signature names that build alone; and replaces the app where it is, wherever that
// is, if this account can write the app and its folder.
test.each([
  {
    case: "signed, in Applications it can change",
    signature: signed,
    folder: "Applications",
    mode: { folder: 0o700, app: 0o700 },
    answer: null,
  },
  {
    case: "signed, in another folder it can change",
    signature: signed,
    folder: "Downloads",
    mode: { folder: 0o700, app: 0o700 },
    answer: null,
  },
  {
    case: "signed ad hoc",
    signature: adHoc,
    folder: "Applications",
    mode: { folder: 0o700, app: 0o700 },
    answer: "unsigned",
  },
  {
    case: "unsigned",
    signature: "code object is not signed at all",
    folder: "Applications",
    mode: { folder: 0o700, app: 0o700 },
    answer: "unsigned",
  },
])("an app $case: $answer", eligibility);

// Not on Windows, where a folder's mode does not deny writing to it.
test.runIf(denies).each([
  {
    case: "in a folder it cannot change",
    signature: signed,
    folder: "Applications",
    mode: { folder: 0o500, app: 0o700 },
    answer: "notWritable",
  },
  {
    case: "that it cannot change, in a folder it can",
    signature: signed,
    folder: "Applications",
    mode: { folder: 0o700, app: 0o500 },
    answer: "notWritable",
  },
])("an app $case: $answer", eligibility);

function eligibility({
  signature,
  folder,
  mode,
  answer,
}: {
  signature: string;
  folder: string;
  mode: { folder: number; app: number };
  answer: string | null;
}): void {
  const bundle = app(folder);
  chmodSync(bundle, mode.app);
  chmodSync(join(home, folder), mode.folder);
  expect(macUnsupported(bundle, signature)).toBe(answer);
}
