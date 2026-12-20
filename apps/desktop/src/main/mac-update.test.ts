import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  canReplace,
  installBundle,
  installedOther,
  removeLeftovers,
} from "./mac-update.ts";

// The bundles are folders whose Info.plist holds the two keys the install step reads, in JSON,
// which plutil also reads; the zip is a folder holding the bundle, which the stand-in ditto copies.
let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mac-update-"));
});
afterEach(() => {
  // A test may leave a folder read-only, which would keep its files from being removed.
  for (const folder of [
    join(home, "Applications"),
    join(home, "Applications", "YourTerms.app"),
  ])
    if (existsSync(folder)) chmodSync(folder, 0o700);
  rmSync(home, { recursive: true, force: true });
});

function app(folder: string, id: string, version: string): string {
  const bundle = join(folder, "YourTerms.app");
  mkdirSync(join(bundle, "Contents"), { recursive: true });
  writeFileSync(
    join(bundle, "Contents", "Info.plist"),
    JSON.stringify({
      CFBundleIdentifier: id,
      CFBundleShortVersionString: version,
    }),
  );
  return bundle;
}

/** The Applications folder with version 2027.1.1 installed, and the zip of `id` at `version`. */
function setUp({ id = "be.yourterms.desktop", version = "2027.1.2" } = {}) {
  const applications = join(home, "Applications");
  const bundle = app(applications, "be.yourterms.desktop", "2027.1.1");
  const zip = join(home, "zip");
  app(zip, id, version);
  return {
    applications,
    bundle,
    zip,
    noteFile: join(home, "update-installed"),
  };
}

/** The version of the bundle at `bundle`, or null when there is none. */
function versionAt(bundle: string): string | null {
  const plist = join(bundle, "Contents", "Info.plist");
  if (!existsSync(plist)) return null;
  return JSON.parse(readFileSync(plist, "utf8")).CFBundleShortVersionString;
}

/** macOS's ditto, codesign, plutil and rm, each answering as it does when `fails` names it. */
function system(fails: string[] = []) {
  return async (command: string, args: string[]): Promise<string> => {
    const name = basename(command);
    if (fails.includes(name)) throw new Error(`${name} exited 1`);
    if (name === "ditto")
      cpSync(args[2] as string, args[3] as string, { recursive: true });
    if (name === "rm")
      rmSync(args[1] as string, { recursive: true, force: true });
    if (name === "plutil") {
      const plist = JSON.parse(readFileSync(args[5] as string, "utf8"));
      return `${plist[args[1] as string]}\n`;
    }
    return "";
  };
}

test("an update puts the new bundle in place, notes its version and leaves the old one for the next start to remove", async () => {
  const { applications, bundle, zip, noteFile } = setUp();
  await installBundle({
    zip,
    version: "2027.1.2",
    bundle,
    noteFile,
    run: system(),
    rename,
  });
  expect(versionAt(bundle)).toBe("2027.1.2");
  expect(installedOther(noteFile, "2027.1.2")).toBeNull();

  await removeLeftovers(bundle, system());
  expect(readdirSync(applications)).toEqual(["YourTerms.app"]);
});

// Each check comes before the running bundle moves, so a refused update leaves it where it was
// and nothing beside it.
test.each([
  { case: "its zip cannot be unpacked", fails: ["ditto"], zip: {} },
  { case: "its app's signature is broken", fails: ["codesign"], zip: {} },
  {
    case: "its app is another app",
    fails: [],
    zip: { id: "com.example.other" },
  },
  {
    case: "its app is another version",
    fails: [],
    zip: { version: "2027.1.3" },
  },
])(
  "an update is refused, leaving the app as it was, when $case",
  async ({ fails, zip: made }) => {
    const { applications, bundle, zip, noteFile } = setUp(made);
    await expect(
      installBundle({
        zip,
        version: "2027.1.2",
        bundle,
        noteFile,
        run: system(fails),
        rename,
      }),
    ).rejects.toThrow();
    expect(versionAt(bundle)).toBe("2027.1.1");
    expect(readdirSync(applications)).toEqual(["YourTerms.app"]);
    expect(existsSync(noteFile)).toBe(false);
  },
);

test("a zip that holds more than one app is refused", async () => {
  const { applications, bundle, zip, noteFile } = setUp();
  // Each app would pass the checks on its own.
  cpSync(join(zip, "YourTerms.app"), join(zip, "Another.app"), {
    recursive: true,
  });
  await expect(
    installBundle({
      zip,
      version: "2027.1.2",
      bundle,
      noteFile,
      run: system(),
      rename,
    }),
  ).rejects.toThrow();
  expect(versionAt(bundle)).toBe("2027.1.1");
  expect(readdirSync(applications)).toEqual(["YourTerms.app"]);
});

test("when the new bundle cannot be renamed into place, the old one is put back", async () => {
  const { applications, bundle, zip, noteFile } = setUp();
  let renames = 0;
  await expect(
    installBundle({
      zip,
      version: "2027.1.2",
      bundle,
      noteFile,
      run: system(),
      // The second rename, the new bundle into place, fails as a full or locked folder makes it.
      rename: async (from, to) => {
        if (++renames === 2) throw new Error("EPERM");
        await rename(from, to);
      },
    }),
  ).rejects.toThrow("EPERM");
  expect(versionAt(bundle)).toBe("2027.1.1");
  expect(readdirSync(applications)).toEqual(["YourTerms.app"]);
  expect(existsSync(noteFile)).toBe(false);
});

test("what an update cut off midway left is removed at the next start", async () => {
  const { applications, bundle } = setUp();
  app(
    join(applications, ".YourTerms.app.update", "new"),
    "be.yourterms.desktop",
    "2027.1.2",
  );
  await removeLeftovers(bundle, system());
  expect(readdirSync(applications)).toEqual(["YourTerms.app"]);
  expect(versionAt(bundle)).toBe("2027.1.1");
});

test("the app that starts after an update says when it is not the version installed, once", () => {
  const noteFile = join(home, "update-installed");
  writeFileSync(noteFile, "2027.1.2");
  expect(installedOther(noteFile, "2027.1.1")).toBe("2027.1.2");
  expect(installedOther(noteFile, "2027.1.1")).toBeNull();
});

// A disk image, and the read-only place macOS runs a translocated app from, are read-only folders.
test.each([
  {
    case: "in a folder it can change",
    folder: 0o700,
    own: 0o700,
    replaces: true,
  },
  { case: "in a read-only folder", folder: 0o500, own: 0o700, replaces: false },
  {
    case: "that is read-only itself",
    folder: 0o700,
    own: 0o500,
    replaces: false,
  },
])(
  "an app $case can replace itself: $replaces",
  ({ folder, own, replaces }) => {
    const { applications, bundle } = setUp();
    chmodSync(applications, folder);
    chmodSync(bundle, own);
    expect(canReplace(bundle)).toBe(replaces);
  },
);
