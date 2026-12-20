// The Mac app's install step (docs/releasing.md#installing-on-macos): the updater (updates.ts)
// hands it the release's zip, checked against the signed list, and this puts the app inside in
// place of the running one, so that each failure leaves the bundle the member had at its path,
// or, when even undoing a rename fails, beside it for the next attempt to put back. Free of
// Electron, so it runs under test: main.ts passes the bundle's path, the system commands and
// renaming.
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { isNewer } from "./updates.ts";

/** Runs a system command and resolves with what it printed; rejects when it fails. */
export type Run = (command: string, args: string[]) => Promise<string>;

/** The `.app` bundle the app runs from, given its executable, `<bundle>/Contents/MacOS/<name>`. */
export const bundleOf = (executable: string) =>
  path.resolve(executable, "../../..");

/**
 * Where an update is unpacked: a hidden folder beside the bundle, so on its volume, where renames
 * move it in and out. Nothing else is ever in it, so it is removed whole at each start, once it
 * holds no bundle that belongs at the bundle's path ([putBack]).
 */
const updateFolder = (bundle: string) =>
  path.join(path.dirname(bundle), `.${path.basename(bundle)}.update`);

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
 * Puts the bundle an update set aside back at its path when nothing is there: an update whose
 * second rename failed and whose first could not be undone leaves it in the update folder, and
 * that folder is never removed while it holds the only app.
 */
async function putBack(
  bundle: string,
  rename: (from: string, to: string) => Promise<void>,
): Promise<void> {
  const old = path.join(updateFolder(bundle), "old.app");
  if (!existsSync(bundle) && existsSync(old)) await rename(old, bundle);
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
 * Puts the app in `zip` in place of `bundle`, once it is the app `version` should be: unpacked
 * beside it, its signature intact, the same bundle ID as `bundle`, `version` its version, and
 * newer than the bundle installed at that moment, which another profile's app may have updated.
 * Right before the swap it asks `stillAllowed` and, when the member may no longer be restarted,
 * removes what it unpacked and resolves "held". The swap is two renames, the running bundle aside
 * and the new one into its place, so no moment holds half an app; when the second fails the first
 * is undone, as in Tauri's updater, which does the same where macOS's atomic swap (`renamex_np`)
 * is not at hand, as it is not in Node. Then it notes `version` in `noteFile` for the next start
 * ([installedOther]) and resolves "installed"; the caller relaunches. The bundle set aside goes at
 * the next start ([removeLeftovers]). Rejects on any failure, with `bundle` as it was, except when
 * the first rename cannot be undone either: the old bundle then stays in the update folder, which
 * the next attempt and the next start put back first.
 */
export async function installBundle({
  zip,
  version,
  bundle,
  noteFile,
  run,
  rename,
  stillAllowed,
}: {
  zip: string;
  version: string;
  bundle: string;
  noteFile: string;
  run: Run;
  rename: (from: string, to: string) => Promise<void>;
  stillAllowed: () => boolean;
}): Promise<"installed" | "held"> {
  const folder = updateFolder(bundle);
  const old = path.join(folder, "old.app");
  await putBack(bundle, rename);
  let unpacked = "";
  try {
    await remove(run, folder);
    await mkdir(folder);
    // `ditto -c -k --keepParent` made the zip, so it holds the one bundle.
    await run("/usr/bin/ditto", ["-x", "-k", zip, path.join(folder, "new")]);
    const entries = await readdir(path.join(folder, "new"));
    if (entries.length !== 1 || !entries[0]?.endsWith(".app"))
      throw new Error(`the zip holds ${JSON.stringify(entries)}, not one app`);
    unpacked = path.join(folder, "new", entries[0]);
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
    if (!isNewer(version, installed))
      throw new Error(`${installed} is installed, so ${version} is no update`);
    if (!stillAllowed()) {
      await remove(run, folder);
      return "held";
    }
    await rename(bundle, old);
  } catch (error) {
    await remove(run, folder);
    throw error;
  }
  try {
    await rename(unpacked, bundle);
  } catch (error) {
    // The update folder is removed only once the bundle is back, since it holds it until then.
    await rename(old, bundle);
    await remove(run, folder);
    throw error;
  }
  await writeFile(noteFile, version).catch((error) =>
    console.error("updates: could not note the version installed", error),
  );
  return "installed";
}

/**
 * Removes what an update left beside `bundle`: the bundle it replaced, or all of an update cut off
 * before its renames, once a bundle set aside with nothing at its path is back there. Run at each
 * start, in the background, since the folder can hold a whole app.
 */
export async function removeLeftovers(
  bundle: string,
  run: Run,
  rename: (from: string, to: string) => Promise<void>,
): Promise<void> {
  try {
    await putBack(bundle, rename);
    await remove(run, updateFolder(bundle));
  } catch (error) {
    console.error("updates: could not clear the update folder", error);
  }
}

/**
 * The version the last update installed, read once from `noteFile` and removed, when the app that
 * started is not it, `running`; null when it is, when no update was installed, or when the note
 * cannot be read, since it runs before the window opens and must never keep it from opening.
 */
export function installedOther(
  noteFile: string,
  running: string,
): string | null {
  let installed: string;
  try {
    installed = readFileSync(noteFile, "utf8").trim();
  } catch {
    return null; // no update installed since the last start, or a note that cannot be read
  }
  try {
    rmSync(noteFile, { force: true });
  } catch (error) {
    console.error("updates: could not remove the version note", error);
  }
  return installed === running || installed === "" ? null : installed;
}
