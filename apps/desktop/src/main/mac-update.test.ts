import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  canReplace,
  prepare,
  type Rename,
  removeLeftovers,
  swap,
  unprepare,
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
  return { applications, bundle, zip };
}

/** The version of the bundle at `bundle`, or null when there is none. */
function versionAt(bundle: string): string | null {
  const plist = join(bundle, "Contents", "Info.plist");
  if (!existsSync(plist)) return null;
  return JSON.parse(readFileSync(plist, "utf8")).CFBundleShortVersionString;
}

/**
 * macOS's ditto, codesign, plutil and rm, each answering as it does when `fails` names it;
 * `unpacking` runs while ditto unpacks, as another program changing the disk meanwhile.
 */
function system(fails: string[] = [], unpacking = () => {}) {
  return async (command: string, args: string[]): Promise<string> => {
    const name = basename(command);
    if (fails.includes(name)) throw new Error(`${name} exited 1`);
    if (name === "ditto") {
      cpSync(args[2] as string, args[3] as string, { recursive: true });
      unpacking();
    }
    if (name === "rm")
      rmSync(args[1] as string, { recursive: true, force: true });
    if (name === "plutil") {
      const plist = JSON.parse(readFileSync(args[5] as string, "utf8"));
      return `${plist[args[1] as string]}\n`;
    }
    return "";
  };
}

/** Renames that fail at the `failing` calls, counted from 1, as a locked folder makes them. */
function renames(failing: number[]): Rename {
  let calls = 0;
  return (from, to) => {
    if (failing.includes(++calls)) throw new Error("EACCES");
    renameSync(from, to);
  };
}

const prepared = (
  { bundle, zip }: ReturnType<typeof setUp>,
  { run = system(), rename = renameSync as Rename } = {},
) => prepare({ zip, version: "2027.1.2", bundle, run, rename });

const lockOf = (applications: string) =>
  join(applications, ".YourTerms.app.update.lock");

test("an update is prepared beside the app, then put in place, and the old bundle goes at the next start", async () => {
  const made = setUp();
  expect(await prepared(made)).toBe("ready");
  expect(versionAt(made.bundle)).toBe("2027.1.1");

  swap(made.bundle, renameSync);
  expect(versionAt(made.bundle)).toBe("2027.1.2");
  expect(existsSync(lockOf(made.applications))).toBe(false);

  await removeLeftovers(made.bundle, system(), renameSync);
  expect(readdirSync(made.applications)).toEqual(["YourTerms.app"]);
});

// Each check comes before anything is put in place, so a refused update leaves the app as it
// was, nothing beside it and no lock held.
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
  async ({ fails, zip }) => {
    const made = setUp(zip);
    expect(await prepared(made, { run: system(fails) })).toBe("failed");
    expect(versionAt(made.bundle)).toBe("2027.1.1");
    expect(readdirSync(made.applications)).toEqual(["YourTerms.app"]);
  },
);

test("a zip that holds more than one app is refused", async () => {
  const made = setUp();
  // Each app would pass the checks on its own.
  cpSync(join(made.zip, "YourTerms.app"), join(made.zip, "Another.app"), {
    recursive: true,
  });
  expect(await prepared(made)).toBe("failed");
  expect(readdirSync(made.applications)).toEqual(["YourTerms.app"]);
});

// Another profile's copy of the app may have updated the bundle since this one started.
test.each([
  { case: "a newer version", installed: "2027.1.3" },
  { case: "the same version", installed: "2027.1.2" },
])(
  "with $case already installed, preparing says which and leaves it",
  async ({ installed }) => {
    const made = setUp({ installed });
    expect(await prepared(made)).toEqual({ installed });
    expect(versionAt(made.bundle)).toBe(installed);
    expect(readdirSync(made.applications)).toEqual(["YourTerms.app"]);
  },
);

// The installed version is read after unpacking, the last moment before the swap: a change while
// unpacking counts.
test("a newer version put in place while the download was unpacked is found", async () => {
  const made = setUp();
  const run = system([], () =>
    writeFileSync(
      join(made.bundle, "Contents", "Info.plist"),
      JSON.stringify({
        CFBundleIdentifier: "be.yourterms.desktop",
        CFBundleShortVersionString: "2027.1.3",
      }),
    ),
  );
  expect(await prepared(made, { run })).toEqual({ installed: "2027.1.3" });
  expect(versionAt(made.bundle)).toBe("2027.1.3");
});

// Two profiles' copies of the app share its bundle: while one prepares or swaps, the other
// neither prepares nor clears the folder it works in.
test("while one copy of the app holds the lock, another neither prepares nor clears its folder", async () => {
  const made = setUp();
  expect(await prepared(made)).toBe("ready");
  const before = readdirSync(join(made.applications, ".YourTerms.app.update"));

  expect(await prepared(made)).toBe("failed");
  await removeLeftovers(made.bundle, system(), renameSync);
  expect(readdirSync(join(made.applications, ".YourTerms.app.update"))).toEqual(
    before,
  );
  swap(made.bundle, renameSync);
  expect(versionAt(made.bundle)).toBe("2027.1.2");
});

test("what preparing unpacked goes, with the lock, when the update is called off", async () => {
  const made = setUp();
  expect(await prepared(made)).toBe("ready");
  await unprepare(made.bundle, system());
  expect(readdirSync(made.applications)).toEqual(["YourTerms.app"]);
  expect(await prepared(made)).toBe("ready");
});

/** A process ID that ran and has ended. */
const ended = () => spawnSync(process.execPath, ["-e", ""]).pid as number;

test.each([
  { case: "whose process has ended", pid: ended, age: 0 },
  // Older than any update takes: its process ID may belong to another program since.
  { case: "older than ten minutes", pid: () => process.pid, age: 11 * 60 },
])("a lock $case is taken over", async ({ pid, age }) => {
  const made = setUp();
  const lock = lockOf(made.applications);
  writeFileSync(lock, String(pid()));
  const then = Date.now() / 1000 - age;
  utimesSync(lock, then, then);
  expect(await prepared(made)).toBe("ready");
});

test("when the new bundle cannot be renamed into place, the old one is put back", async () => {
  const made = setUp();
  expect(await prepared(made)).toBe("ready");
  expect(() => swap(made.bundle, renames([2]))).toThrow("EACCES");
  expect(versionAt(made.bundle)).toBe("2027.1.1");
  expect(existsSync(lockOf(made.applications))).toBe(false);
});

// The second rename and the undoing of the first both fail: the only app is the one set aside,
// which neither the next attempt nor the next start may delete.
test("an app set aside by a swap that could not be undone is put back by the next attempt, before anything else", async () => {
  const made = setUp();
  expect(await prepared(made)).toBe("ready");
  expect(() => swap(made.bundle, renames([2, 3]))).toThrow("EACCES");
  expect(versionAt(made.bundle)).toBeNull();

  expect(await prepared(made, { run: system(["ditto"]) })).toBe("failed");
  expect(versionAt(made.bundle)).toBe("2027.1.1");
});

test("an app set aside by a swap that could not be undone is put back at the next start", async () => {
  const made = setUp();
  expect(await prepared(made)).toBe("ready");
  expect(() => swap(made.bundle, renames([2, 3]))).toThrow("EACCES");

  await removeLeftovers(made.bundle, system(), renameSync);
  expect(versionAt(made.bundle)).toBe("2027.1.1");
  expect(readdirSync(made.applications)).toEqual(["YourTerms.app"]);
});

test("an app set aside that cannot be put back is never removed", async () => {
  const made = setUp();
  expect(await prepared(made)).toBe("ready");
  expect(() => swap(made.bundle, renames([2, 3]))).toThrow("EACCES");

  await removeLeftovers(made.bundle, system(), renames([1]));
  expect(await prepared(made, { rename: renames([1]) })).toBe("failed");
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
  await removeLeftovers(bundle, system(), renameSync);
  expect(readdirSync(applications)).toEqual(["YourTerms.app"]);
  expect(versionAt(bundle)).toBe("2027.1.1");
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
