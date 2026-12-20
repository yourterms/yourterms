// The Mac app's install step (docs/releasing.md#installing-on-macos), which carries out what the
// updater's core decides (update-core.ts): `prepare` unpacks the release's zip, checked against
// the signed list, beside the installed bundle and checks the app in it; `swap` puts it in place
// of the running one by two renames; `unprepare` and `removeLeftovers` clear what is left. Every
// failure leaves the bundle the member had at its path, or, when even undoing a rename fails,
// beside it, where the next attempt and the next start put it back first. A lock beside the
// bundle keeps two copies of the app, on two profiles, from working on it at once. Free of
// Electron, so it runs under test: main.ts passes the bundle's path, the system commands and
// renaming.
import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { isNewer } from "./update-core.ts";
import type { Prepared } from "./updates.ts";

/** Runs a system command and resolves with what it printed; rejects when it fails. */
export type Run = (command: string, args: string[]) => Promise<string>;
/** Renames at once, so nothing else runs between a decision and the rename it allows. */
export type Rename = (from: string, to: string) => void;

/** The `.app` bundle the app runs from, given its executable, `<bundle>/Contents/MacOS/<name>`. */
export const bundleOf = (executable: string) =>
  path.resolve(executable, "../../..");

/**
 * Where an update is unpacked: a hidden folder beside the bundle, so on its volume, where renames
 * move it in and out. Nothing else is ever in it, so it is removed whole, once it holds no bundle
 * that belongs at the bundle's path ([putBack]).
 */
const updateFolder = (bundle: string) =>
  path.join(path.dirname(bundle), `.${path.basename(bundle)}.update`);

/** The lock on the update folder and the bundle: a file holding its owner's process ID. */
const lockFile = (bundle: string) => `${updateFolder(bundle)}.lock`;

/**
 * Whether the app can replace its bundle by renames, which needs this account to be able to write
 * both the bundle and the folder holding it: true when it can; else "location" for an app outside
 * an Applications folder, such as on its disk image, which macOS mounts read-only, or translocated,
 * which macOS runs from a randomised read-only place until the member moves it; and "permission"
 * for one in an Applications folder this account cannot change, which moving does not help.
 */
export function canReplace(
  bundle: string,
  home: string,
): true | "location" | "permission" {
  try {
    accessSync(path.dirname(bundle), constants.W_OK);
    accessSync(bundle, constants.W_OK);
    return true;
  } catch {
    const folder = path.dirname(bundle);
    return folder === "/Applications" ||
      folder === path.join(home, "Applications")
      ? "permission"
      : "location";
  }
}

/**
 * How long a lock can be held: from preparing to the swap, seconds. One older is left from a copy
 * that ended without releasing it, whose process ID may since belong to another program.
 */
const LOCK_MS = 10 * 60 * 1000;

/**
 * Takes the lock, which another live process may hold, as another profile's copy of the app; one
 * whose owner has ended, or older than any update takes, is taken over. False when it is held.
 */
function lock(bundle: string): boolean {
  const file = lockFile(bundle);
  for (const _ of [1, 2]) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    if (held(file)) return false;
    rmSync(file, { force: true });
  }
  return false;
}

/** Whether the lock in `file` is held: recent, and its owner runs or is still writing its ID. */
function held(file: string): boolean {
  try {
    if (Date.now() - statSync(file).mtimeMs > LOCK_MS) return false;
    const pid = Number(readFileSync(file, "utf8"));
    if (!Number.isInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Gone meanwhile, or its owner has ended.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const unlock = (bundle: string) => rmSync(lockFile(bundle), { force: true });

/**
 * Puts the bundle an update set aside back at its path when nothing is there: an update whose
 * second rename failed and whose first could not be undone leaves it in the update folder, and
 * that folder is never removed while it holds the only app. Throws when it cannot.
 */
function putBack(bundle: string, rename: Rename): void {
  const old = path.join(updateFolder(bundle), "old.app");
  if (!existsSync(bundle) && existsSync(old)) rename(old, bundle);
}

/**
 * Removes `folder` with macOS's rm: Electron's own `fs` takes an `app.asar` inside a bundle for a
 * folder, so its `rm` stops at the one in each bundle it removes.
 */
const remove = (run: Run, folder: string) => run("/bin/rm", ["-rf", folder]);

/** One key of a bundle's Info.plist, as macOS's plutil reads it. */
async function infoKey(run: Run, bundle: string, key: string): Promise<string> {
  const plist = path.join(bundle, "Contents", "Info.plist");
  return (
    await run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist])
  ).trim();
}

/**
 * Unpacks `zip` beside `bundle` and checks that it holds the app `version` should be: one app,
 * its signature intact, the same bundle ID as `bundle` and `version` its version. Last, it reads
 * the version installed at `bundle` now, which another copy of the app may have updated: a
 * version no older than `version` there ends it with `{ installed }`. "ready" keeps the lock and
 * what it unpacked for `swap` or `unprepare`; anything else releases both.
 */
export async function prepare({
  zip,
  version,
  bundle,
  run,
  rename,
}: {
  zip: string;
  version: string;
  bundle: string;
  run: Run;
  rename: Rename;
}): Promise<Prepared> {
  if (!lock(bundle)) return "failed";
  const folder = updateFolder(bundle);
  try {
    putBack(bundle, rename);
  } catch (error) {
    // The only app is in the update folder, which stays as it is.
    console.error("updates: could not put the app back", error);
    unlock(bundle);
    return "failed";
  }
  try {
    await remove(run, folder);
    await mkdir(folder);
    // `ditto -c -k --keepParent` made the zip, so it holds the one bundle.
    await run("/usr/bin/ditto", ["-x", "-k", zip, path.join(folder, "new")]);
    const entries = await readdir(path.join(folder, "new"));
    if (entries.length !== 1 || !entries[0]?.endsWith(".app"))
      throw new Error(`the zip holds ${JSON.stringify(entries)}, not one app`);
    const unpacked = path.join(folder, "new", entries[0]);
    await run("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      unpacked,
    ]);
    const [id, ownId, unpackedVersion] = await Promise.all([
      infoKey(run, unpacked, "CFBundleIdentifier"),
      infoKey(run, bundle, "CFBundleIdentifier"),
      infoKey(run, unpacked, "CFBundleShortVersionString"),
    ]);
    if (id !== ownId) throw new Error(`the zip's app is ${id}, not ${ownId}`);
    if (unpackedVersion !== version)
      throw new Error(`the zip's app is ${unpackedVersion}, not ${version}`);
    const installed = await infoKey(run, bundle, "CFBundleShortVersionString");
    if (isNewer(version, installed)) return "ready";
    await unprepare(bundle, run);
    return { installed };
  } catch (error) {
    console.error(`updates: ${version} could not be prepared`, error);
    await unprepare(bundle, run);
    return "failed";
  }
}

/** Removes what `prepare` unpacked and releases the lock. */
export async function unprepare(bundle: string, run: Run): Promise<void> {
  await remove(run, updateFolder(bundle)).catch((error) =>
    console.error("updates: could not remove", error),
  );
  unlock(bundle);
}

/**
 * Puts the app `prepare` unpacked in place of `bundle`, by two renames at once: the running bundle
 * aside, into the update folder, and the new one into its place, so no moment holds half an app;
 * when the second fails the first is undone, as in Tauri's updater, which does the same where
 * macOS's atomic swap (`renamex_np`) is not at hand, as it is not in Node. The bundle set aside
 * goes at the next start ([removeLeftovers]). Throws on any failure, with `bundle` as it was,
 * unless undoing fails too: the old bundle then stays in the update folder for the next attempt
 * and the next start to put back. Releases the lock either way.
 */
export function swap(bundle: string, rename: Rename): void {
  const folder = updateFolder(bundle);
  const old = path.join(folder, "old.app");
  try {
    const [entry] = readdirSync(path.join(folder, "new"));
    const unpacked = path.join(folder, "new", entry ?? "");
    rename(bundle, old);
    try {
      rename(unpacked, bundle);
    } catch (error) {
      rename(old, bundle);
      throw error;
    }
  } finally {
    unlock(bundle);
  }
}

/**
 * Removes what an update left beside `bundle`: the bundle it replaced, or what an update cut off
 * midway left, once a bundle set aside with nothing at its path is back there. Run at each start,
 * in the background, since the folder can hold a whole app; skipped while another copy of the app
 * holds the lock.
 */
export async function removeLeftovers(
  bundle: string,
  run: Run,
  rename: Rename,
): Promise<void> {
  if (!lock(bundle)) return;
  try {
    putBack(bundle, rename);
    await remove(run, updateFolder(bundle));
  } catch (error) {
    console.error("updates: could not clear the update folder", error);
  } finally {
    unlock(bundle);
  }
}
