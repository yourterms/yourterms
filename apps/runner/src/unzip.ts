// Reads a zip archive, for skills a member adds as a zip (skills.ts). Node has no zip reader, and
// a skill needs only the common case: stored or deflated files, without encryption or Zip64.
import { inflateRawSync } from "node:zlib";
import { MAX_FILE_BYTES } from "@yourterms/protocol";

/** One file of a zip archive, by its path in the archive. */
export type ZipEntry = { name: string; data: Uint8Array };

/** Why a zip could not be read, safe to show. */
export class ZipError extends Error {}

const END_OF_DIRECTORY = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;

/** Whether the bytes are a zip archive, by their content. */
export function isZip(data: Uint8Array): boolean {
  const start = Buffer.from(data.subarray(0, 4)).toString("latin1");
  return start === "PK\x03\x04" || start === "PK\x05\x06";
}

/**
 * The archive's files, folders left out, read from its central directory. Throws a `ZipError`
 * when the archive is damaged or uses what this reader does not, or once its files unpack to more
 * than `MAX_FILE_BYTES`, before inflating past it.
 */
export function unzip(zip: Uint8Array): ZipEntry[] {
  const bytes = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const check = (ok: boolean, message = "The zip is damaged.") => {
    if (!ok) throw new ZipError(message);
  };
  const end = bytes.lastIndexOf(END_OF_DIRECTORY);
  check(end !== -1 && end + 22 <= bytes.length);
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  const entries: ZipEntry[] = [];
  let left = MAX_FILE_BYTES;
  for (let index = 0; index < count; index++) {
    check(
      at + 46 <= bytes.length && bytes.readUInt32LE(at) === DIRECTORY_ENTRY,
    );
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    const packed = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.toString("utf8", at + 46, at + 46 + nameLength);
    at +=
      46 +
      nameLength +
      bytes.readUInt16LE(at + 30) +
      bytes.readUInt16LE(at + 32);
    check((flags & 1) === 0, "The zip is encrypted.");
    if (name.endsWith("/")) continue;
    check(size <= left, "The unpacked skill is larger than 10 MB.");
    check(
      local + 30 <= bytes.length && bytes.readUInt32LE(local) === LOCAL_HEADER,
    );
    const start =
      local +
      30 +
      bytes.readUInt16LE(local + 26) +
      bytes.readUInt16LE(local + 28);
    check(start + packed <= bytes.length);
    const stored = bytes.subarray(start, start + packed);
    let data: Uint8Array;
    if (method === 0) data = stored;
    else if (method === 8) {
      try {
        // One byte past what is left, so a file that unpacks larger than it said is caught.
        data = inflateRawSync(stored, { maxOutputLength: left + 1 });
      } catch {
        throw new ZipError("The zip is damaged.");
      }
    } else
      throw new ZipError(
        "The zip uses a compression method other than deflate.",
      );
    check(data.length === size);
    left -= size;
    entries.push({ name, data });
  }
  return entries;
}
