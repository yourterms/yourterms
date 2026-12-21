// The Mac app's part of its update (docs/releasing.md#the-macos-app): which copies of the app can
// update themselves, and the feed that offers Electron's built-in updater, Squirrel.Mac, the zip
// this app downloaded and checked against the signed list, and nothing else. Squirrel.Mac reads its
// feed over HTTP only, so the feed is a server on 127.0.0.1, as electron-updater's MacUpdater
// serves one: a JSON entry naming the zip, with its SHA-256 and size, which Squirrel.Mac checks
// again before it unpacks it, and the zip. Free of Electron, so it runs under test.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Platform } from "./updates.ts";

/** The `.app` bundle the app runs from, given its executable, `<bundle>/Contents/MacOS/<name>`. */
export const bundleOf = (executable: string) =>
  path.resolve(executable, "../../..");

/** Why a Mac release does not update itself; true when it does. */
export type MacSupport = true | "location" | "permission" | "unsigned";

/**
 * Whether the Mac app at `bundle` can update itself, as Squirrel.Mac replaces it: it is signed with
 * a certificate (`signature`, codesign's description of it), since Squirrel.Mac takes only an
 * update that meets the running app's designated requirement and an ad hoc signature's names that
 * build alone ("unsigned"); and this account can write both the bundle and the folder holding it,
 * else Squirrel.Mac would ask for an administrator's password, or refuse a read-only volume such as
 * the disk image or the place macOS runs a newly downloaded app from until it is moved:
 * "location" outside an Applications folder, where moving it there helps, "permission" in one.
 */
export function macSupport(
  bundle: string,
  home: string,
  signature: string,
): MacSupport {
  if (!/^Authority=/m.test(signature)) return "unsigned";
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

/** codesign's description of the signature on `bundle`, empty when it cannot tell. */
export function signatureOf(bundle: string): string {
  try {
    // codesign writes its description to standard error.
    return execFileSync("/usr/bin/codesign", ["-dvv", bundle], {
      encoding: "utf8",
      stdio: ["ignore", "ignore", "pipe"],
    });
  } catch (error) {
    return String((error as { stderr?: string }).stderr ?? "");
  }
}

/**
 * macOS: the release's zip of the app, and a feed that serves it to Squirrel.Mac on 127.0.0.1 at
 * an address the system picks, under two names no one can guess, one for the JSON entry and one
 * for the zip; every other request, and every method but GET, is refused, and nothing is cached
 * or redirected. `close` stops it, whatever came of the update.
 */
export const mac: Platform = {
  files: (version) => [`YourTerms-${version}-mac-arm64.zip`],
  feed: async ([zip]) => {
    if (!zip) throw new Error("no zip to offer");
    const size = statSync(zip).size;
    const hash = createHash("sha256");
    await pipeline(createReadStream(zip), hash);
    const sha256 = hash.digest("hex");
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
      close: () => {
        server.close();
        server.closeAllConnections();
      },
    };
  },
};
