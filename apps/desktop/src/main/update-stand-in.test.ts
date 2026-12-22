import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { updateStandIn } from "./update-stand-in.ts";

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
