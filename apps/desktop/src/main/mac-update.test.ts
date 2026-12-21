import { type ChildProcess, spawn } from "node:child_process";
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  canReplace,
  INSTALLER,
  prepare,
  removeReplaced,
} from "./mac-update.ts";

// A bundle here is a folder whose Info.plist holds `key=value` lines, which the stand-ins for
// plutil read; the zip is a folder holding the bundle, which the stand-in ditto copies. The
// installer, a shell script, runs for real, on this system's sh, mv and rm.
let home = "";
const started: ChildProcess[] = [];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mac-update-"));
});
afterEach(() => {
  for (const each of started.splice(0)) each.kill("SIGKILL");
  // A test may leave a folder read-only, which would keep its files from being removed.
  for (const folder of [
    home,
    ...readdirSync(home).map((each) => join(home, each)),
  ])
    chmodSync(folder, 0o700);
  rmSync(home, { recursive: true, force: true });
});

function app(
  folder: string,
  version: string,
  id = "be.yourterms.desktop",
): string {
  const bundle = join(folder, "YourTerms.app");
  mkdirSync(join(bundle, "Contents"), { recursive: true });
  writeFileSync(
    join(bundle, "Contents", "Info.plist"),
    `CFBundleIdentifier=${id}\nCFBundleShortVersionString=${version}\n`,
  );
  return bundle;
}

/** The version of the bundle at `bundle`, or null when there is none. */
function versionAt(bundle: string): string | null {
  const plist = join(bundle, "Contents", "Info.plist");
  if (!existsSync(plist)) return null;
  return (
    /CFBundleShortVersionString=(.*)/.exec(readFileSync(plist, "utf8"))?.[1] ??
    null
  );
}

/** macOS's ditto, codesign, plutil, rm and ps, each answering as it does when `fails` names it. */
function system(fails: string[] = [], running: string[] = []) {
  return async (command: string, args: string[]): Promise<string> => {
    const name = basename(command);
    if (fails.includes(name)) throw new Error(`${name} exited 1`);
    if (name === "ditto")
      cpSync(args[2] as string, args[3] as string, { recursive: true });
    if (name === "rm")
      rmSync(args[1] as string, { recursive: true, force: true });
    if (name === "plutil") {
      const text = readFileSync(args[5] as string, "utf8");
      return `${new RegExp(`${args[1]}=(.*)`).exec(text)?.[1]}\n`;
    }
    if (name === "ps") return running.map((each) => `${each}\n`).join("");
    return "";
  };
}

// The download: the app in the zip must be one app, signed, this app and the version offered.

function download({ id = "be.yourterms.desktop", version = "2027.1.2" } = {}) {
  const bundle = app(join(home, "Applications"), "2027.1.1");
  const zip = join(home, "Updates", "job", "YourTerms-2027.1.2-mac-arm64.zip");
  app(zip, version, id);
  return { bundle, zip };
}

test("a download's app is unpacked beside it and passes its checks", async () => {
  const { bundle, zip } = download();
  await prepare({ zip, version: "2027.1.2", bundle, run: system() });
  expect(versionAt(join(`${zip}.unpacked`, "YourTerms.app"))).toBe("2027.1.2");
});

test.each([
  { case: "its zip cannot be unpacked", fails: ["ditto"], made: {} },
  { case: "its signature is broken", fails: ["codesign"], made: {} },
  { case: "it is another app", fails: [], made: { id: "com.example.other" } },
  { case: "it is another version", fails: [], made: { version: "2027.1.3" } },
])("a download whose app $case fails", async ({ fails, made }) => {
  const { bundle, zip } = download(made);
  await expect(
    prepare({ zip, version: "2027.1.2", bundle, run: system(fails) }),
  ).rejects.toThrow();
});

test("a zip that holds more than one app fails", async () => {
  const { bundle, zip } = download();
  // Each app would pass the checks on its own.
  cpSync(join(zip, "YourTerms.app"), join(zip, "Another.app"), {
    recursive: true,
  });
  await expect(
    prepare({ zip, version: "2027.1.2", bundle, run: system() }),
  ).rejects.toThrow();
});

// The installer: the hand-over, as the app does it, with stand-ins for macOS's open and plutil.

/** A file at `file` that is executable, holding `script`. */
function tool(file: string, script: string): string {
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  return file;
}

type Hand = {
  /** The bundle installed, version 2027.1.1 unless `installed` says otherwise. */
  bundle: string;
  /** The folder beside it the installer works in. */
  beside: string;
  /** The app, which the installer waits to close. */
  appProcess: ChildProcess;
  installer: ChildProcess;
  /** What macOS's open was asked to start, by version, in order. */
  opened: () => string[];
  /** The installer's exit code, once it ends. */
  ended: Promise<number | null>;
  taken: string;
};

/**
 * Starts the installer for 2027.1.2 beside a bundle of `installed`, as the app does, with the app's
 * process a sleep; `openFails` names the versions macOS's open will not start.
 */
function handOver({
  installed = "2027.1.1",
  openFails = [] as string[],
  before = (_: { bundle: string; beside: string }) => {},
} = {}): Hand {
  const applications = join(home, "Applications");
  const bundle = app(applications, installed);
  const beside = join(applications, ".YourTerms.app.update");
  const handover = join(home, "Updates", "handover");
  const fresh = app(join(handover, "zip.unpacked"), "2027.1.2");
  const log = join(home, "opened");
  writeFileSync(log, "");
  const plutil = tool(join(home, "plutil"), `sed -n "s/^$2=//p" "$6"`);
  const open = tool(
    join(home, "open"),
    `v=$(sed -n 's/^CFBundleShortVersionString=//p' "$2/Contents/Info.plist")
echo "$v $3 $4" >> "${log}"
case " ${openFails.join(" ")} " in *" $v "*) exit 1;; esac`,
  );
  before({ bundle, beside });
  const appProcess = spawn("sleep", ["30"]);
  started.push(appProcess);
  const taken = join(handover, "attempt.taken");
  const installer = spawn(
    "/bin/sh",
    ["-c", INSTALLER, "installer", "--user-data-dir=profile"],
    {
      env: {
        PATH: process.env.PATH,
        YT_PID: String(appProcess.pid),
        YT_BUNDLE: bundle,
        YT_NEW: fresh,
        YT_TAKEN: taken,
        YT_ATTEMPT: "attempt",
        YT_RECORD: join(home, "Updates", "update.log"),
        YT_OPEN: open,
        YT_PLUTIL: plutil,
      },
      stdio: "ignore",
    },
  );
  started.push(installer);
  const ended = new Promise<number | null>((resolve) =>
    installer.once("exit", resolve),
  );
  const opened = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { bundle, beside, appProcess, installer, opened, ended, taken };
}

/** Waits for the installer to say it took over, claims that as the app does, and closes the app. */
async function claimAndClose({ taken, appProcess }: Hand): Promise<void> {
  await expect.poll(() => existsSync(taken), { timeout: 4000 }).toBe(true);
  renameSync(taken, taken.replace(".taken", ".accepted"));
  appProcess.kill();
}

const record = () => readFileSync(join(home, "Updates", "update.log"), "utf8");

test("the installer puts the new version in place once the app closes, starts it with the app's arguments, and keeps the old one beside", async () => {
  const hand = handOver();
  await claimAndClose(hand);
  expect(await hand.ended).toBe(0);
  expect(versionAt(hand.bundle)).toBe("2027.1.2");
  expect(versionAt(join(hand.beside, "old.app"))).toBe("2027.1.1");
  expect(hand.opened()).toEqual(["2027.1.2 --args --user-data-dir=profile"]);
  expect(existsSync(`${hand.beside}.lock`)).toBe(false);
  expect(record()).toContain("macOS started 2027.1.2");
});

// As the Windows installer does when Windows will not start the new version.
test("when macOS will not start the new version, the installer puts the old one back and starts it", async () => {
  const hand = handOver({ openFails: ["2027.1.2"] });
  await claimAndClose(hand);
  expect(await hand.ended).toBe(2);
  expect(versionAt(hand.bundle)).toBe("2027.1.1");
  expect(hand.opened()).toEqual([
    "2027.1.2 --args --user-data-dir=profile",
    "2027.1.1 --args --user-data-dir=profile",
  ]);
  expect(readdirSync(hand.beside)).toEqual([]);
  expect(record()).toContain("put 2027.1.1 back");
});

test("when the new version cannot be put in place, the installer puts the old one back and starts it", async () => {
  const hand = handOver();
  await expect.poll(() => existsSync(hand.taken), { timeout: 4000 }).toBe(true);
  // What it was to put in place is gone, as a disk failing would make it.
  rmSync(join(hand.beside, "new.app"), { recursive: true });
  await claimAndClose(hand);
  expect(await hand.ended).toBe(2);
  expect(versionAt(hand.bundle)).toBe("2027.1.1");
  expect(hand.opened()).toEqual(["2027.1.1 --args --user-data-dir=profile"]);
});

// Another profile's copy of the app may have installed it, or a newer one, since this one started.
test.each([
  { case: "a newer version", installed: "2027.1.3" },
  { case: "the same version", installed: "2027.1.2" },
])(
  "with $case installed, the installer changes nothing and does not take over",
  async ({ installed }) => {
    const hand = handOver({ installed });
    expect(await hand.ended).toBe(2);
    expect(existsSync(hand.taken)).toBe(false);
    expect(versionAt(hand.bundle)).toBe(installed);
  },
);

test("while another installer holds the lock, the installer changes nothing", async () => {
  const hand = handOver({
    before: ({ beside }) =>
      writeFileSync(`${beside}.lock`, String(process.pid)),
  });
  expect(await hand.ended).toBe(2);
  expect(existsSync(hand.taken)).toBe(false);
  expect(versionAt(hand.bundle)).toBe("2027.1.1");
  expect(record()).toContain("another installer is running");
});

test("a lock whose installer has ended is taken over", async () => {
  const gone = spawn("true");
  await new Promise((resolve) => gone.once("exit", resolve));
  const hand = handOver({
    before: ({ beside }) => writeFileSync(`${beside}.lock`, String(gone.pid)),
  });
  await claimAndClose(hand);
  expect(await hand.ended).toBe(0);
  expect(versionAt(hand.bundle)).toBe("2027.1.2");
});

// A run cut off between its two renames left the app aside, with nothing at its path.
test("the installer puts back what a run cut off left aside, before anything else", async () => {
  const hand = handOver({
    before: ({ bundle, beside }) => {
      mkdirSync(beside);
      renameSync(bundle, join(beside, "old.app"));
    },
  });
  await claimAndClose(hand);
  expect(await hand.ended).toBe(0);
  expect(record()).toContain("put the earlier version back");
  expect(versionAt(hand.bundle)).toBe("2027.1.2");
});

// The app closed without claiming the installer's word: it did not close for this update.
test("when the app closes without taking the update, the installer changes nothing", async () => {
  const hand = handOver();
  await expect.poll(() => existsSync(hand.taken), { timeout: 4000 }).toBe(true);
  hand.appProcess.kill();
  expect(await hand.ended).toBe(2);
  expect(versionAt(hand.bundle)).toBe("2027.1.1");
  expect(hand.opened()).toEqual([]);
});

// The app takes the hand-over back (update-core.ts, rule 4) by ending the installer.
test("an installer ended while it waits for the app changes nothing and lets go of the lock", async () => {
  const hand = handOver();
  await expect.poll(() => existsSync(hand.taken), { timeout: 4000 }).toBe(true);
  hand.installer.kill();
  await hand.ended;
  expect(versionAt(hand.bundle)).toBe("2027.1.1");
  expect(existsSync(`${hand.beside}.lock`)).toBe(false);
});

// The start of the new version is the proof it starts: only then does the old one go.

function replaced() {
  const applications = join(home, "Applications");
  const bundle = app(applications, "2027.1.2");
  const beside = join(applications, ".YourTerms.app.update");
  app(join(beside, "x"), "2027.1.1");
  renameSync(join(beside, "x", "YourTerms.app"), join(beside, "old.app"));
  return { bundle, beside };
}

test("the new version's start removes the version it replaced", async () => {
  const { bundle, beside } = replaced();
  expect(await removeReplaced(bundle, system())).toBe(
    "removed the version it replaced",
  );
  expect(existsSync(beside)).toBe(false);
});

test.each([
  {
    case: "a process runs it",
    running: (old: string) => [`${old}/Contents/MacOS/YourTerms`],
    lock: false,
  },
  { case: "an installer is running", running: () => [], lock: true },
])("the version replaced stays while $case", async ({ running, lock }) => {
  const { bundle, beside } = replaced();
  if (lock) writeFileSync(`${beside}.lock`, String(process.pid));
  expect(
    await removeReplaced(bundle, system([], running(join(beside, "old.app")))),
  ).toMatch(/^left the version it replaced/);
  expect(versionAt(join(beside, "old.app"))).toBe("2027.1.1");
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
    const bundle = app(join(home, folder), "2027.1.1");
    chmodSync(join(home, folder), mode);
    chmodSync(bundle, own);
    expect(canReplace(bundle, home)).toBe(answer);
    chmodSync(bundle, 0o700);
  },
);
