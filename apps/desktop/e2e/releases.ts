// A stand-in for GitHub's releases, for the flows of the app's own update (updates.e2e.ts): a
// local server that lists one Stable release, newer than the app, or a newer one once published,
// with the files the running platform's update takes, as the app's own update names them (Windows'
// package and its list, or the Mac's zip), and a list of SHA-256 sums signed by a throwaway key, as
// the release skill and promotion sign a real one (docs/releasing.md#the-signed-list). The app takes it through `YOURTERMS_UPDATE_STAND_IN`
// (src/main/update-stand-in.ts), whose package is a shell script that the stand-in for the built-in
// updater runs once the app has quit; it writes the new version where the app reads it at its next
// start, or fails.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

/** The version the app runs as, the one the stand-in releases, and the one `publish` adds. */
export const RUNNING = "2027.1.1";
export const RELEASED = "2027.1.2";
export const NEWER = "2027.1.3";

export type Releases = Awaited<ReturnType<typeof startReleases>>;

/**
 * Starts the server in `root`. With `installs` false the package fails, as one that could not
 * replace the app's files does, so the app opens again as it was.
 */
export async function startReleases(root: string, { installs = true } = {}) {
  const folder = join(root, "stand-in");
  mkdirSync(folder, { recursive: true });
  const key = join(folder, "key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);

  /**
   * A release of `version`: the package, with Squirrel.Windows' list of it on Windows and Linux or
   * as the Mac's zip on a Mac, its signed list and its notes, by file name.
   */
  function release(version: string) {
    const mac = process.platform === "darwin";
    const name = mac
      ? `YourTerms-${version}-mac-arm64.zip`
      : `YourTerms-${version}-full.nupkg`;
    const lists: [string, string][] = mac
      ? []
      : [
          [
            `YourTerms-${version}-x64-RELEASES`,
            `0000000000000000000000000000000000000000 ${name} 1\n`,
          ],
        ];
    // Large enough that a few chunks fill the ring step by step; padded with comments the shell
    // skips.
    const pkg = [
      "#!/bin/sh",
      installs
        ? `printf '%s\\n' ${version} > "$YOURTERMS_UPDATE_STAND_IN/version"`
        : "exit 1",
      "exit 0",
      ...Array.from({ length: 4096 }, () => `# ${"-".repeat(60)}`),
      "",
    ].join("\n");
    const sha256 = (text: string) =>
      createHash("sha256").update(text).digest("hex");
    const sums = [[name, pkg] as [string, string], ...lists]
      .map(([file, text]) => `${sha256(text)}  ${file}\n`)
      .join("");
    const signed = join(folder, `SHA256SUMS-${version}`);
    writeFileSync(signed, sums);
    execFileSync("ssh-keygen", [
      "-q",
      "-Y",
      "sign",
      "-f",
      key,
      "-n",
      "yourterms-stable",
      signed,
    ]);
    const signature = readFileSync(`${signed}.sig`, "utf8");
    return {
      version,
      pkg,
      files: new Map([[name, pkg], ...lists, ["SHA256SUMS", sums]]),
      notes: `What's new.\n\n### Stable signature\n\n\`\`\`\n${signature}\`\`\`\n`,
    };
  }
  let latest = release(RELEASED);

  let held: Promise<void> | null = null;
  let letGo = () => {};
  /** How many times the package was asked for. */
  let downloads = 0;
  const server = createServer(async (request, response) => {
    const url = request.url ?? "";
    const shown = latest;
    if (url === "/releases/latest") {
      const base = `http://127.0.0.1:${port()}/download/${shown.version}`;
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          tag_name: `v${shown.version}`,
          draft: false,
          prerelease: false,
          body: shown.notes,
          assets: [...shown.files].map(([name, text]) => ({
            name,
            browser_download_url: `${base}/${name}`,
            size: Buffer.byteLength(text),
          })),
        }),
      );
      return;
    }
    const text = shown.files.get(
      url.replace(`/download/${shown.version}/`, ""),
    );
    if (text === undefined) {
      response.statusCode = 404;
      response.end();
      return;
    }
    if (text !== shown.pkg) {
      response.end(text);
      return;
    }
    downloads++;
    // Half the package, so the ring shows 50%, then the rest once the flow lets it go.
    const half = Math.ceil(text.length / 2);
    response.write(text.slice(0, half));
    await held;
    response.end(text.slice(half));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = () => (server.address() as AddressInfo).port;

  return {
    /** How many times the package was asked for so far. */
    downloads: () => downloads,
    /**
     * Holds the stand-in for the built-in updater before it is ready, as one slow to unpack, until
     * the returned function lets it go.
     */
    holdPrepare(): () => void {
      writeFileSync(join(folder, "hold"), "");
      return () => rmSync(join(folder, "hold"), { force: true });
    },
    /** Makes NEWER the release the list names, from the next check on. */
    publish(): void {
      latest = release(NEWER);
    },
    /** Holds the package's second half until the returned function is called. */
    hold(): () => void {
      held = new Promise((resolve) => {
        letGo = resolve;
      });
      return () => {
        held = null;
        letGo();
      };
    },
    /**
     * The environment that makes the app take these releases, as version RUNNING, and open again
     * with `reopen` once the package has run.
     */
    env(reopen: string[]): Record<string, string> {
      writeFileSync(join(folder, "version"), `${RUNNING}\n`);
      const publicKey = readFileSync(`${key}.pub`, "utf8").trim();
      writeFileSync(
        join(folder, "stand-in.json"),
        JSON.stringify({
          releases: `http://127.0.0.1:${port()}/releases`,
          keys: { stable: [publicKey], latest: [publicKey] },
          reopen,
        }),
      );
      return { YOURTERMS_UPDATE_STAND_IN: folder };
    },
    close: () =>
      new Promise<void>((resolve) => {
        letGo();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
