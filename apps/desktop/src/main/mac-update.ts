// The Mac app's install step (docs/releasing.md#installing-on-macos), which carries out what the
// updater's core decides (update-core.ts), as the installer does on Windows:
//
// - `prepare`, part of the download: unpacks the release's zip, checked against the signed list,
//   beside it and checks the app in it, so a download ends ready only with an app that can go in;
// - `runMacInstaller`, the hand-over: starts INSTALLER, a shell script, detached, which takes the
//   lock beside the bundle, says it took over as the Windows installer does, waits for the app to
//   close, moves the running bundle aside and the new one into its place, and starts it; when that
//   cannot be done, or macOS will not start the new version, it puts the earlier one back and
//   starts that. The earlier one stays beside the bundle until the new version's start removes it;
// - `removeReplaced`, at a start: removes it, this start being the proof the new version starts.
//
// Free of Electron, so it runs under test: main.ts passes the bundle's path and the system
// commands.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  statSync,
} from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { named, note, RECORD, takeOver, unpacked } from "./updates.ts";

/** Runs a system command and resolves with what it printed; rejects when it fails. */
export type Run = (command: string, args: string[]) => Promise<string>;

/** The `.app` bundle the app runs from, given its executable, `<bundle>/Contents/MacOS/<name>`. */
export const bundleOf = (executable: string) =>
  path.resolve(executable, "../../..");

/**
 * Beside the bundle: the hidden folder the installer works in, on the bundle's volume, where it
 * keeps the version it replaced, as `old.app`, and the lock that lets one installer at a time work
 * on the bundle, across the app's profiles, a file holding its process ID.
 */
const besideOf = (bundle: string) =>
  path.join(path.dirname(bundle), `.${path.basename(bundle)}.update`);

/**
 * Whether the app can replace its bundle, which needs this account to be able to write both the
 * bundle and the folder holding it: true when it can; else "location" for an app outside an
 * Applications folder, such as on its disk image, which macOS mounts read-only, or translocated,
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

/** One key of a bundle's Info.plist, as macOS's plutil reads it. */
async function infoKey(run: Run, bundle: string, key: string): Promise<string> {
  const plist = path.join(bundle, "Contents", "Info.plist");
  return (
    await run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist])
  ).trim();
}

/**
 * Unpacks `zip` into `<zip>.unpacked` and checks that it holds the app `version` should be: one
 * app, its signature intact (`codesign --verify --deep --strict`), the same bundle ID as `bundle`
 * and `version` its version. Rejects otherwise. macOS's rm removes, as Electron's own fs takes the
 * `app.asar` in a bundle for a folder.
 */
export async function prepare({
  zip,
  version,
  bundle,
  run,
}: {
  zip: string;
  version: string;
  bundle: string;
  run: Run;
}): Promise<void> {
  const into = unpacked(zip);
  await run("/bin/rm", ["-rf", into]);
  // `ditto -c -k --keepParent` made the zip, so it holds the one bundle.
  await run("/usr/bin/ditto", ["-x", "-k", zip, into]);
  const entries = await readdir(into);
  if (entries.length !== 1 || !entries[0]?.endsWith(".app"))
    throw new Error(`the zip holds ${JSON.stringify(entries)}, not one app`);
  const app = path.join(into, entries[0]);
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  const [id, ownId, appVersion] = await Promise.all([
    infoKey(run, app, "CFBundleIdentifier"),
    infoKey(run, bundle, "CFBundleIdentifier"),
    infoKey(run, app, "CFBundleShortVersionString"),
  ]);
  if (id !== ownId) throw new Error(`the zip's app is ${id}, not ${ownId}`);
  if (appVersion !== version)
    throw new Error(`the zip's app is ${appVersion}, not ${version}`);
}

/**
 * The Mac's installer: a shell script, run detached by `/bin/sh -c`, with the arguments the app was
 * started with and these in its environment: YT_PID, the app's process; YT_BUNDLE, its bundle;
 * YT_NEW, the app `prepare` unpacked; YT_TAKEN, the file that says it took over; YT_ATTEMPT and
 * YT_RECORD, for the record of attempts; YT_OPEN and YT_PLUTIL, macOS's `open` and `plutil`. It
 * exits 0 once macOS started the new version, 2 when it is not installed. Its record names no path.
 */
export const INSTALLER = String.raw`
set -u
bundle=$YT_BUNDLE
beside="$(dirname "$bundle")/.$(basename "$bundle").update"
old="$beside/old.app"
lock="$beside.lock"
note() { printf '%s installer %s: %s\r\n' "$(date -u '+%Y-%m-%d %H:%M:%S')Z" "$YT_ATTEMPT" "$1" >> "$YT_RECORD" 2>/dev/null || :; }
version() { "$YT_PLUTIL" -extract CFBundleShortVersionString raw -o - "$1/Contents/Info.plist" 2>/dev/null; }
newer() { awk -v a="$1" -v b="$2" 'BEGIN { split(a, x, "."); split(b, y, "."); for (i = 1; i <= 3; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 } exit 1 }'; }
start() { app=$1; shift; "$YT_OPEN" -n "$app" --args "$@"; }
trap 'exit 2' HUP INT TERM

# One installer at a time works on the bundle, across the app's profiles. A lock whose installer
# has ended, or older than an install takes, is taken over.
take() { (set -C; echo $$ > "$lock") 2>/dev/null; }
if ! take; then
  holder=$(cat "$lock" 2>/dev/null || :)
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null && [ -z "$(find "$lock" -mmin +10 2>/dev/null)" ]; then
    note "another installer is running"; exit 2
  fi
  rm -f "$lock"
  take || { note "could not take the lock"; exit 2; }
fi
trap 'rm -f "$lock"' EXIT
mkdir -p "$beside" || { note "could not make its folder"; exit 2; }
new=$(version "$YT_NEW")
note "started for $new"

# Recovery: a run cut off between its two renames left the earlier version aside.
if [ ! -e "$bundle" ] && [ -d "$old" ]; then
  mv "$old" "$bundle" || { note "could not put the earlier version back"; exit 2; }
  note "put the earlier version back"
fi
installed=$(version "$bundle")
# Another profile's copy may have installed this version, or a newer one, meanwhile.
newer "$new" "$installed" || { note "$installed is installed, not older than $new"; exit 2; }
if [ -d "$old" ]; then
  if ps -axo comm= | grep -qF "$old/"; then note "a version kept from an earlier update still runs"; exit 2; fi
  rm -rf "$old"
fi
rm -rf "$beside/new.app"
mv "$YT_NEW" "$beside/new.app" || { note "could not move the new version beside the app"; exit 2; }

# Taken over: the app claims this by renaming it, and closes, or ends this installer.
: > "$YT_TAKEN" || { note "could not say it took over"; exit 2; }
while kill -0 "$YT_PID" 2>/dev/null; do sleep 0.1; done
if rm "$YT_TAKEN" 2>/dev/null; then note "the app closed without taking the update"; exit 2; fi
note "the app closed"

if ! mv "$bundle" "$old"; then
  note "could not move $installed aside"
  start "$bundle" "$@" && note "macOS started $installed" || note "macOS did not start $installed"
  exit 2
fi
if ! mv "$beside/new.app" "$bundle"; then
  note "could not put $new in place"
  if mv "$old" "$bundle"; then note "put $installed back"; else note "could not put $installed back"; fi
  start "$bundle" "$@" && note "macOS started $installed" || note "macOS did not start $installed"
  exit 2
fi
if start "$bundle" "$@"; then note "macOS started $new"; exit 0; fi
note "macOS did not start $new"
rm -rf "$beside/failed.app"
if mv "$bundle" "$beside/failed.app" && mv "$old" "$bundle"; then note "put $installed back"; else note "could not put $installed back"; fi
start "$bundle" "$@" && note "macOS started $installed" || note "macOS did not start $installed"
rm -rf "$beside/failed.app"
exit 2
`;

/**
 * Hands the bundle over to INSTALLER, for the app `prepare` unpacked from `zip`, as `runInstaller`
 * does on Windows: it resolves, with what stops it, once INSTALLER has said it took over and waits
 * for the app to close; it rejects, and the app stays open, when INSTALLER ends first or says
 * nothing within a minute.
 */
export function runMacInstaller(
  zip: string,
  {
    bundle,
    open = "/usr/bin/open",
    plutil = "/usr/bin/plutil",
  }: { bundle: string; open?: string; plutil?: string },
): Promise<() => void> {
  const folder = path.dirname(zip);
  const record = path.join(folder, "..", RECORD);
  const attempt = randomUUID().slice(0, 8);
  const args = process.argv.slice(1);
  const [app] = readdirSync(unpacked(zip));
  note(
    record,
    `app: attempt ${attempt}: starting the installer ${args.map(named).join(" ")}`,
    true,
  );
  const child = spawn("/bin/sh", ["-c", INSTALLER, "installer", ...args], {
    cwd: folder,
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      YT_PID: String(process.pid),
      YT_BUNDLE: bundle,
      YT_NEW: path.join(unpacked(zip), app ?? ""),
      YT_TAKEN: path.join(folder, `${attempt}.taken`),
      YT_ATTEMPT: attempt,
      YT_RECORD: record,
      YT_OPEN: open,
      YT_PLUTIL: plutil,
    },
  });
  return takeOver(child, folder, attempt, record);
}

/**
 * Removes the version INSTALLER replaced, beside `bundle`, which it keeps until the new version has
 * started, this start being the proof: never while an installer holds the lock, nor while a process
 * runs the copy it would remove, as another profile's app may. What it did, for the record; null
 * when there was nothing to do.
 */
export async function removeReplaced(
  bundle: string,
  run: Run,
): Promise<string | null> {
  const beside = besideOf(bundle);
  const old = path.join(beside, "old.app");
  if (!existsSync(old) || !existsSync(bundle)) return null;
  if (await locked(`${beside}.lock`))
    return "left the version it replaced, as an installer is running; the next start tries again";
  const running = await run("/bin/ps", ["-axo", "comm="]);
  if (running.split("\n").some((line) => line.startsWith(`${old}/`)))
    return "left the version it replaced, which a process runs; the next start tries again";
  await run("/bin/rm", ["-rf", beside]);
  return "removed the version it replaced";
}

/** Whether the lock in `file` is held: there, recent, and its installer still runs. */
async function locked(file: string): Promise<boolean> {
  try {
    if (Date.now() - statSync(file).mtimeMs > 10 * 60 * 1000) return false;
    const pid = Number((await readFile(file, "utf8")).trim());
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
