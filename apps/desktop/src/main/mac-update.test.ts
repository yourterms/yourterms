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
    home,
    ...readdirSync(home).map((each) => join(home, each)),
  ])
    chmodSync(folder, 0o700);
  for (const folder of ["Applications", "Downloads"].map((each) =>
    join(home, each, "YourTerms.app"),
  ))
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

/**
 * An Applications folder (or `folder`) with `installed` installed, and the zip of `id` at
 * `version`.
 */
function setUp({
  id = "be.yourterms.desktop",
  version = "2027.1.2",
  installed = "2027.1.1",
  folder = "Applications",
} = {}) {
  const applications = join(home, folder);
  const bundle = app(applications, "be.yourterms.desktop", installed);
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

/** The install step on `bundle`, with the system and renames given, the member still away. */
const install = (
  { bundle, zip, noteFile }: ReturnType<typeof setUp>,
  {
    run = system(),
    move = rename as (from: string, to: string) => Promise<void>,
    stillAllowed = (): boolean => true,
  } = {},
) =>
  installBundle({
    zip,
    version: "2027.1.2",
    bundle,
    noteFile,
    run,
    rename: move,
    stillAllowed,
  });

/** Renames that fail at the `failing` calls, counted from 1, as a locked folder makes them. */
function renames(failing: number[]) {
  let calls = 0;
  return async (from: string, to: string) => {
    if (failing.includes(++calls)) throw new Error("EACCES");
    await rename(from, to);
  };
}

test("an update puts the new bundle in place, notes its version and leaves the old one for the next start to remove", async () => {
  const made = setUp();
  expect(await install(made)).toBe("installed");
  expect(versionAt(made.bundle)).toBe("2027.1.2");
  expect(readFileSync(made.noteFile, "utf8")).toBe("2027.1.2");

  await removeLeftovers(made.bundle, system(), rename);
  expect(readdirSync(made.applications)).toEqual(["YourTerms.app"]);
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
  // Another profile's app may have updated the bundle since this app started.
  {
    case: "a newer version is installed meanwhile",
    fails: [],
    zip: { installed: "2027.1.3" },
  },
  {
    case: "the same version is installed meanwhile",
    fails: [],
    zip: { installed: "2027.1.2" },
  },
])(
  "an update is refused, leaving the app as it was, when $case",
  async ({ fails, zip }) => {
    const made = setUp(zip);
    const before = versionAt(made.bundle);
    await expect(install(made, { run: system(fails) })).rejects.toThrow();
    expect(versionAt(made.bundle)).toBe(before);
    expect(readdirSync(made.applications)).toEqual(["YourTerms.app"]);
    expect(existsSync(made.noteFile)).toBe(false);
  },
);

test("a zip that holds more than one app is refused", async () => {
  const made = setUp();
  // Each app would pass the checks on its own.
  cpSync(join(made.zip, "YourTerms.app"), join(made.zip, "Another.app"), {
    recursive: true,
  });
  await expect(install(made)).rejects.toThrow();
  expect(versionAt(made.bundle)).toBe("2027.1.1");
  expect(readdirSync(made.applications)).toEqual(["YourTerms.app"]);
});

// An automatic update checked that the member was away before it began unpacking; one who came
// back meanwhile, or attached files, must not be restarted under them.
test("an update the member may no longer be restarted for, once unpacked and checked, is held and changes nothing", async () => {
  const made = setUp();
  expect(await install(made, { stillAllowed: () => false })).toBe("held");
  expect(versionAt(made.bundle)).toBe("2027.1.1");
  expect(readdirSync(made.applications)).toEqual(["YourTerms.app"]);
  expect(existsSync(made.noteFile)).toBe(false);
});

test("when the new bundle cannot be renamed into place, the old one is put back", async () => {
  const made = setUp();
  await expect(install(made, { move: renames([2]) })).rejects.toThrow("EACCES");
  expect(versionAt(made.bundle)).toBe("2027.1.1");
  expect(readdirSync(made.applications)).toEqual(["YourTerms.app"]);
  expect(existsSync(made.noteFile)).toBe(false);
});

// The second rename and the undoing of the first both fail: the only app is the one set aside,
// which neither Try again nor the next start may delete.
test("an app set aside by an update that could not undo its first rename is put back before anything else, by the next attempt", async () => {
  const made = setUp();
  await expect(install(made, { move: renames([2, 3]) })).rejects.toThrow(
    "EACCES",
  );
  expect(versionAt(made.bundle)).toBeNull();

  await expect(install(made, { run: system(["ditto"]) })).rejects.toThrow();
  expect(versionAt(made.bundle)).toBe("2027.1.1");
});

test("an app set aside by an update that could not undo its first rename is put back at the next start", async () => {
  const made = setUp();
  await expect(install(made, { move: renames([2, 3]) })).rejects.toThrow(
    "EACCES",
  );

  await removeLeftovers(made.bundle, system(), rename);
  expect(versionAt(made.bundle)).toBe("2027.1.1");
  expect(readdirSync(made.applications)).toEqual(["YourTerms.app"]);
});

test("an app set aside that cannot be put back is never removed", async () => {
  const made = setUp();
  await expect(install(made, { move: renames([2, 3]) })).rejects.toThrow(
    "EACCES",
  );

  await removeLeftovers(made.bundle, system(), renames([1]));
  await expect(install(made, { move: renames([1]) })).rejects.toThrow("EACCES");
  expect(
    versionAt(join(made.applications, ".YourTerms.app.update", "old.app")),
  ).toBe("2027.1.1");
});

test("what an update cut off midway left is removed at the next start", async () => {
  const { applications, bundle } = setUp();
  app(
    join(applications, ".YourTerms.app.update", "new"),
    "be.yourterms.desktop",
    "2027.1.2",
  );
  await removeLeftovers(bundle, system(), rename);
  expect(readdirSync(applications)).toEqual(["YourTerms.app"]);
  expect(versionAt(bundle)).toBe("2027.1.1");
});

test("the app that starts after an update says when it is not the version installed, once", () => {
  const noteFile = join(home, "update-installed");
  writeFileSync(noteFile, "2027.1.2");
  expect(installedOther(noteFile, "2027.1.1")).toBe("2027.1.2");
  expect(installedOther(noteFile, "2027.1.1")).toBeNull();
});

// It runs before the window opens: a note that cannot be read or removed must not stop that.
test.each([
  {
    case: "cannot be removed",
    note: "2027.1.2",
    running: "2027.1.1",
    answer: "2027.1.2",
  },
  {
    case: "matches but cannot be removed",
    note: "2027.1.2",
    running: "2027.1.2",
    answer: null,
  },
  { case: "is empty", note: "", running: "2027.1.1", answer: null },
])("a version note that $case never throws", ({ note, running, answer }) => {
  const folder = join(home, "profile");
  mkdirSync(folder);
  writeFileSync(join(folder, "update-installed"), note);
  chmodSync(folder, 0o500);
  expect(installedOther(join(folder, "update-installed"), running)).toBe(
    answer,
  );
});

test("a version note that cannot be read never throws", () => {
  mkdirSync(join(home, "update-installed"));
  expect(installedOther(join(home, "update-installed"), "2027.1.1")).toBeNull();
});

// A disk image, and the read-only place macOS runs a translocated app from, are read-only folders
// outside Applications; an Applications folder this account cannot change is not helped by moving.
test.each([
  {
    case: "in Applications it can change",
    folder: "Applications",
    mode: 0o700,
    own: 0o700,
    answer: true,
  },
  {
    case: "in an Applications folder it cannot change",
    folder: "Applications",
    mode: 0o500,
    own: 0o700,
    answer: "permission",
  },
  {
    case: "in Applications, read-only itself",
    folder: "Applications",
    mode: 0o700,
    own: 0o500,
    answer: "permission",
  },
  {
    case: "in a read-only folder elsewhere",
    folder: "Downloads",
    mode: 0o500,
    own: 0o700,
    answer: "location",
  },
])(
  "an app $case can replace itself: $answer",
  ({ folder, mode, own, answer }) => {
    const { applications, bundle } = setUp({ folder });
    chmodSync(applications, mode);
    chmodSync(bundle, own);
    expect(canReplace(bundle, home)).toBe(answer);
  },
);
