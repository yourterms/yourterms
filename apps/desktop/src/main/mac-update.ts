// The Mac app's install step (docs/releasing.md#installing-on-macos): the updater (updates.ts)
// hands it the release's zip, checked against the signed list, and this puts the app inside in
// place of the running one, so that each failure leaves the bundle the member had. Free of
// Electron, so it runs under test: main.ts passes the bundle's path, the system commands and
// renaming.
import { accessSync, constants, readFileSync, rmSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

/** Runs a system command and resolves with what it printed; rejects when it fails. */
export type Run = (command: string, args: string[]) => Promise<string>;

/** The `.app` bundle the app runs from, given its executable, `<bundle>/Contents/MacOS/<name>`. */
export const bundleOf = (executable: string) =>
  path.resolve(executable, "../../..");

/**
 * Where an update is unpacked: a hidden folder beside the bundle, so on its volume, where renames
 * move it in and out. Nothing else is ever in it, so it is removed whole at each start.
 */
const updateFolder = (bundle: string) =>
  path.join(path.dirname(bundle), `.${path.basename(bundle)}.update`);

/**
 * Whether the app can replace its bundle by renames: both the bundle and the folder holding it are
 * writable. A disk image is mounted read-only, and a translocated app, which macOS runs from a
 * randomised read-only place until the member moves it, is read-only too.
 */
export function canReplace(bundle: string): boolean {
  try {
    accessSync(path.dirname(bundle), constants.W_OK);
    accessSync(bundle, constants.W_OK);
    return true;
  } catch {
    return false;
  }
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
 * beside it, its signature intact, the same bundle ID as `bundle` and `version` its version. The
 * swap is two renames, the running bundle aside and the new one into its place, so no moment holds
 * half an app; when the second fails the first is undone, as in Tauri's updater, which does the same
 * where macOS's atomic swap (`renamex_np`) is not at hand, as it is not in Node. Then it notes `version` in `noteFile`
 * for the next start ([installedOther]) and resolves; the caller relaunches. The bundle set aside
 * goes at the next start ([removeLeftovers]). Rejects, with `bundle` as it was, on any failure.
 */
export async function installBundle({
  zip,
  version,
  bundle,
  noteFile,
  run,
  rename,
}: {
  zip: string;
  version: string;
  bundle: string;
  noteFile: string;
  run: Run;
  rename: (from: string, to: string) => Promise<void>;
}): Promise<void> {
  const folder = updateFolder(bundle);
  const old = path.join(folder, "old.app");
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
}

/**
 * Removes what an update left beside `bundle`: the bundle it replaced, or all of an update cut off
 * before its renames. Run at each start, in the background, since the folder can hold a whole app.
 */
export async function removeLeftovers(bundle: string, run: Run): Promise<void> {
  await remove(run, updateFolder(bundle)).catch((error) =>
    console.error("updates: could not remove", error),
  );
}

/**
 * The version the last update installed, read once from `noteFile` and removed, when the app that
 * started is not it, `running`; null when it is, or when no update was installed.
 */
export function installedOther(
  noteFile: string,
  running: string,
): string | null {
  let installed: string;
  try {
    installed = readFileSync(noteFile, "utf8");
  } catch {
    return null; // no update installed since the last start
  }
  rmSync(noteFile, { force: true });
  return installed === running ? null : installed;
}
