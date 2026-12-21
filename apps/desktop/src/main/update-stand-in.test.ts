import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { mac } from "./mac-update.ts";
import { updateStandIn } from "./update-stand-in.ts";
import { windows } from "./updates.ts";

let folder = "";
afterEach(() => rmSync(folder, { recursive: true, force: true }));

// The stand-in replaces the release list and the keys a release must be signed with, so an
// installed app must never take it, whatever its environment says.
test.each([
  { build: "a packaged build", packaged: true, takes: false },
  { build: "a build that is not packaged", packaged: false, takes: true },
])(
  "$build takes the releases YOURTERMS_UPDATE_STAND_IN names: $takes",
  ({ packaged, takes }) => {
    folder = mkdtempSync(join(tmpdir(), "stand-in-"));
    writeFileSync(join(folder, "version"), "2027.1.1\n");
    writeFileSync(
      join(folder, "stand-in.json"),
      JSON.stringify({
        releases: "http://127.0.0.1:9/releases",
        keys: { stable: [], latest: [] },
        reopen: [],
      }),
    );
    const standIn = updateStandIn(packaged, () => {}, {
      YOURTERMS_UPDATE_STAND_IN: folder,
    });
    expect(standIn?.version ?? null).toBe(takes ? "2027.1.1" : null);
  },
);

// The end-to-end flows run on Linux and on a Mac, where the app's own update makes the Mac's feed.
test.each([
  {
    platform: "Windows'",
    make: () => windows,
    files: ["YourTerms-2027.1.2-x64-RELEASES", "YourTerms-2027.1.2-full.nupkg"],
  },
  {
    platform: "the Mac's",
    make: () => mac(join(folder, "app", "YourTerms.app")),
    files: ["YourTerms-2027.1.2-mac-arm64.zip"],
  },
])(
  "the stand-in takes the update from $platform feed",
  async ({ make, files }) => {
    folder = mkdtempSync(join(tmpdir(), "stand-in-"));
    mkdirSync(join(folder, "app", "YourTerms.app"), { recursive: true });
    writeFileSync(join(folder, "version"), "2027.1.1\n");
    writeFileSync(
      join(folder, "stand-in.json"),
      JSON.stringify({ releases: "", keys: {}, reopen: [] }),
    );
    const platform = make();
    expect(platform.files("2027.1.2")).toEqual(files);
    const update = "#!/bin/sh\nexit 0\n";
    for (const file of files)
      writeFileSync(
        join(folder, file),
        file.endsWith("RELEASES") ? "" : update,
      );
    mkdirSync(join(folder, "feed"));
    const feed = await platform.feed(
      files.map((file) => {
        const bytes = file.endsWith("RELEASES") ? "" : update;
        return {
          path: join(folder, file),
          sum: createHash("sha256").update(bytes).digest("hex"),
          size: bytes.length,
        };
      }),
      join(folder, "feed"),
    );
    const standIn = updateStandIn(false, () => {}, {
      YOURTERMS_UPDATE_STAND_IN: folder,
    });
    await standIn?.builtIn.prepare(feed.url);
    await feed.close();
    expect(readFileSync(join(folder, "installed.sh"), "utf8")).toBe(update);
  },
);
