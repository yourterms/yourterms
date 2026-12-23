// The Mac app's part of its update (docs/releasing.md#how-the-mac-app-updates): which copies of the
// app can update themselves, and the feed that offers Electron's built-in updater, Squirrel.Mac,
// the zip this app downloaded and checked against the signed list, and nothing else. Squirrel.Mac
// reads its feed over HTTP only, so the feed is a server on 127.0.0.1, as electron-updater's
// MacUpdater serves one: a JSON entry naming the zip, with the SHA-256 the signed list gives it and
// its size, which Squirrel.Mac compares with the zip it fetched before it unpacks it, and the zip.
// Free of Electron, so it runs under test.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, createReadStream, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Unsupported } from "../preload/bridge.ts";
import {
  CannotUpdate,
  type Checked,
  Mismatch,
  type Platform,
} from "./updates.ts";

/** The `.app` bundle the app runs from, given its executable, `<bundle>/Contents/MacOS/<name>`. */
export const bundleOf = (executable: string) =>
  path.resolve(executable, "../../..");

/**
 * Why the Mac app at `bundle` cannot update itself, or null when it can: it must be signed with a
 * certificate (`signature`, codesign's description of it), because Squirrel.Mac takes only an
 * update that meets the running app's designated requirement and an ad hoc signature's requirement
 * names that one build alone; and this account must be able to write it, as `writeAccess` says.
 * Where it lives does not matter.
 */
export function macUnsupported(
  bundle: string,
  signature: string,
): Unsupported | null {
  if (!/^Authority=/m.test(signature)) return "unsigned";
  return writeAccess(bundle);
}

/**
 * Whether this account can write both the bundle and the folder that holds it, as Squirrel.Mac
 * replaces it: null when it can; "readOnly" on a read-only volume, such as the disk image or the
 * place macOS runs a newly downloaded app from until it is moved, which Squirrel.Mac refuses;
 * "notWritable" otherwise, where Squirrel.Mac would ask for an administrator's password.
 */
export function writeAccess(bundle: string): "readOnly" | "notWritable" | null {
  try {
    accessSync(path.dirname(bundle), constants.W_OK);
    accessSync(bundle, constants.W_OK);
    return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EROFS"
      ? "readOnly"
      : "notWritable";
  }
}

/** codesign's description of the signature on `bundle`, which it writes to standard error. */
export function signatureOf(bundle: string): string {
  return (
    spawnSync("/usr/bin/codesign", ["-dvv", bundle], {
      encoding: "utf8",
    }).stderr ?? ""
  );
}

/**
 * macOS, for the app at `bundle`: the release's zip of the app, and a feed that serves it to
 * Squirrel.Mac on 127.0.0.1 at an address the system picks, under two names no one can guess, one
 * for the JSON entry and one for the zip; every other request, and every method but GET, is
 * refused, and nothing is cached or redirected. The entry declares the zip's SHA-256 from the signed
 * list and the size it had when it matched, so Squirrel.Mac takes only those bytes; a saved zip that
 * no longer has them makes no feed (`Mismatch`). Nor does an app this account can no longer write,
 * checked last, so Squirrel.Mac never asks for an administrator's password for an app that lost
 * that access after it started (`CannotUpdate`). `close` stops the server and removes `folder`, and
 * a feed that cannot be made removes it itself.
 */
export function mac(bundle: string): Platform {
  return {
    files: (version) => [`YourTerms-${version}-mac-arm64.zip`],
    feed: async (files, folder) => {
      try {
        return await serve(bundle, files, folder);
      } catch (error) {
        await rm(folder, { recursive: true, force: true });
        throw error;
      }
    },
  };
}

/** The feed `mac` makes, which starts serving only once every check has passed. */
async function serve(
  bundle: string,
  [checked]: Checked[],
  folder: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  if (!checked) throw new Error("no zip to offer");
  const { path: zip, sum: sha256, size } = checked;
  const hash = createHash("sha256");
  await pipeline(createReadStream(zip), hash);
  if (hash.digest("hex") !== sha256 || statSync(zip).size !== size)
    throw new Mismatch(
      `${path.basename(zip)} is no longer what the signed list says`,
    );
  const access = writeAccess(bundle);
  if (access) throw new CannotUpdate(access);
  const entry = `/${randomBytes(32).toString("hex")}.json`;
  const file = `/${randomBytes(32).toString("hex")}.zip`;
  const server = createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store");
    if (
      request.method !== "GET" ||
      (request.url !== entry && request.url !== file)
    ) {
      response.statusCode = 404;
      response.end();
      return;
    }
    if (request.url === entry) {
      const { port } = server.address() as AddressInfo;
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          url: `http://127.0.0.1:${port}${file}`,
          sha256,
          size,
        }),
      );
      return;
    }
    response.setHeader("Content-Type", "application/zip");
    response.setHeader("Content-Length", String(size));
    void pipeline(createReadStream(zip), response).catch((error) =>
      console.error("updates: the feed could not send the zip", error),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${entry}`,
    close: async () => {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      await rm(folder, { recursive: true, force: true });
    },
  };
}
