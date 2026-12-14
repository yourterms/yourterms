// The file viewer's Open with your default app and Show in folder, in the main process (main.ts):
// the name a copy of an agent's file gets on this system, and the copy in a folder such as
// Downloads. The name and the bytes are the agent's, so nothing here trusts them: a name becomes a
// plain file name the system accepts, and a file already in the folder is compared only when it is
// a plain file of the same size, never through a link.
import { constants } from "node:fs";
import { type FileHandle, lstat, open, writeFile } from "node:fs/promises";
import path from "node:path";

/** Windows' reserved device names, which no file may take, whatever its extension. */
const reserved = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * The last part of `name` as a file name on `platform`, or null for one that names no file. On
 * Windows the characters it refuses become `_`, a reserved device name gets a `_` in front, and
 * trailing dots and spaces go; elsewhere only `/` separates parts.
 */
export function copyName(
  name: string,
  platform: NodeJS.Platform,
): string | null {
  const windows = platform === "win32";
  const base = (windows ? path.win32 : path.posix).basename(name);
  if (base === "" || base === "." || base === ".." || base.includes("\0"))
    return null;
  if (!windows) return base;
  const plain = base
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Windows refuses control characters in names
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/, "");
  if (plain === "") return null;
  return reserved.test(plain) ? `_${plain}` : plain;
}

/** Writes a new file, failing if anything is there; on Windows with a browser download's mark. */
export async function saveCopy(
  file: string,
  bytes: Uint8Array,
  platform: NodeJS.Platform,
): Promise<void> {
  await writeFile(file, bytes, { flag: "wx" });
  if (platform === "win32")
    await writeFile(
      `${file}:Zone.Identifier`,
      "[ZoneTransfer]\r\nZoneId=3\r\n",
    );
}

/**
 * The file in `folder` that holds `bytes` as `name`, or as `name (2)` and so on when another entry
 * takes the name: one already there with the same bytes, else a new one; null when none of the
 * first 100 names is free.
 */
export async function inFolder(
  folder: string,
  name: string,
  bytes: Uint8Array,
  platform: NodeJS.Platform,
): Promise<string | null> {
  const { name: stem, ext } = path.parse(name);
  for (let n = 1; n <= 100; n++) {
    const file = path.join(folder, n === 1 ? name : `${stem} (${n})${ext}`);
    const there = await holds(file, bytes);
    if (there === "same") return file;
    if (there === "other") continue;
    try {
      await saveCopy(file, bytes, platform);
      return file;
    } catch {
      // Taken meanwhile: the next name.
    }
  }
  return null;
}

/**
 * Whether `file` is free, holds `bytes`, or is anything else. Only a plain file of the bytes' size
 * is read, and only the one `lstat` found (no link followed, on Windows too), so a large file or a
 * link in the name's place costs one look.
 */
async function holds(
  file: string,
  bytes: Uint8Array,
): Promise<"free" | "same" | "other"> {
  const found = await lstat(file).catch(() => null);
  if (found === null) return "free";
  if (!found.isFile() || found.size !== bytes.length) return "other";
  let handle: FileHandle | undefined;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (info.ino !== found.ino || info.size !== bytes.length) return "other";
    const there = Buffer.alloc(bytes.length);
    await handle.read(there, 0, bytes.length, 0);
    return there.equals(bytes) ? "same" : "other";
  } catch {
    return "other";
  } finally {
    await handle?.close();
  }
}
