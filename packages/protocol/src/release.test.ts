import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, expect, test } from "vitest";
import { type Channel, readSignedSums } from "./release.ts";
import releaseKeys from "./release-key.json" with { type: "json" };

// Throwaway keys made by OpenSSH's ssh-keygen, and signatures made as the publish job and the
// maintainer's promotion make them, so the check is tested against the real tool's output.
const dir = mkdtempSync(join(tmpdir(), "release-test-"));
afterAll(() => rmSync(dir, { recursive: true }));

function newKey(name: string): string {
  execFileSync("ssh-keygen", [
    "-q",
    "-t",
    "ed25519",
    "-N",
    "",
    "-f",
    join(dir, name),
  ]);
  return readFileSync(join(dir, `${name}.pub`), "utf8");
}

function sign(key: string, sums: string, namespace: string): string {
  const file = join(dir, "SHA256SUMS");
  writeFileSync(file, sums);
  rmSync(`${file}.sig`, { force: true });
  execFileSync("ssh-keygen", [
    "-q",
    "-Y",
    "sign",
    "-f",
    join(dir, key),
    "-n",
    namespace,
    file,
  ]);
  return readFileSync(`${file}.sig`, "utf8");
}

/** The notes of a release promoted to Stable, as the promotion command writes them. */
function promoted(signature: string): string {
  return `### Fixed\n\n- Messages keep their order (#2).\n\n### Stable signature\n\n\`\`\`\n${signature.trim()}\n\`\`\`\n`;
}

const latestKey = newKey("latest");
const stableKey = newKey("stable");
const backupKey = newKey("backup");
newKey("other");
// The built-in keys are the throwaway ones, as release-key.json holds the real ones.
const keys = releaseKeys as Record<Channel, string[]>;
beforeEach(() => {
  keys.latest = [latestKey];
  keys.stable = [stableKey, backupKey];
});

const sums = `${"a".repeat(64)}  YourTerms-Setup-2027.1.3-x64.exe\n${"b".repeat(64)}  yourterms-host-2027.1.3-linux-x64.tar.gz\n`;
const bytes = Buffer.from(sums);
type Release = { notes: string; signature?: string };
const byAutomation = () => sign("latest", sums, "yourterms-latest");
const byMaintainer = (key = "stable") =>
  promoted(sign(key, sums, "yourterms-stable"));

test("a list the automation key signed gives each file's sum on Latest", () => {
  expect([
    ...readSignedSums("latest", bytes, {
      notes: "### Fixed\n",
      signature: byAutomation(),
    }),
  ]).toEqual([
    ["YourTerms-Setup-2027.1.3-x64.exe", "a".repeat(64)],
    ["yourterms-host-2027.1.3-linux-x64.tar.gz", "b".repeat(64)],
  ]);
});

test.each<[string, Channel, () => Release]>([
  [
    "Stable takes the maintainer's signature",
    "stable",
    () => ({ notes: byMaintainer() }),
  ],
  [
    "Stable takes his backup key's",
    "stable",
    () => ({ notes: byMaintainer("backup") }),
  ],
  [
    "Latest takes it too, without SHA256SUMS.sig",
    "latest",
    () => ({ notes: byMaintainer() }),
  ],
  [
    "a broken block before the good one does not hide it",
    "stable",
    () => ({
      notes: `-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n${byMaintainer()}`,
    }),
  ],
  [
    "an unfinished block before the good one does not hide it",
    "stable",
    () => ({
      notes: `-----BEGIN SSH SIGNATURE-----\nAAAA\n${byMaintainer()}`,
    }),
  ],
])("%s", (_, channel, release) => {
  expect(readSignedSums(channel, bytes, release()).size).toBe(2);
});

test.each<[string, Channel, () => [Uint8Array, Release]]>([
  [
    "the automation's signature on Stable",
    "stable",
    () => [bytes, { notes: "", signature: byAutomation() }],
  ],
  [
    "the automation's signature pasted into the notes on Stable",
    "stable",
    () => [bytes, { notes: promoted(byAutomation()) }],
  ],
  [
    "the maintainer's key in the automation's namespace",
    "latest",
    () => [
      bytes,
      { notes: "", signature: sign("stable", sums, "yourterms-latest") },
    ],
  ],
  [
    "a changed list",
    "latest",
    () => [
      Buffer.from(sums.replace("a", "c")),
      { notes: byMaintainer(), signature: byAutomation() },
    ],
  ],
  [
    "another key's signature",
    "latest",
    () => [
      bytes,
      {
        notes: promoted(sign("other", sums, "yourterms-stable")),
        signature: sign("other", sums, "yourterms-latest"),
      },
    ],
  ],
  [
    "a signature in another namespace",
    "latest",
    () => [bytes, { notes: "", signature: sign("latest", sums, "file") }],
  ],
  [
    "a cut-off signature",
    "latest",
    () => [bytes, { notes: "", signature: byAutomation().slice(0, 200) }],
  ],
])("refuses %s", (_, channel, args) => {
  const [list, release] = args();
  expect(() => readSignedSums(channel, list, release)).toThrow(
    `no ${channel} key signed`,
  );
});

test("refuses every list while release-key.json holds no key", () => {
  const release = { notes: byMaintainer(), signature: byAutomation() };
  keys.latest = [];
  keys.stable = [];
  expect(() => readSignedSums("latest", bytes, release)).toThrow();
});

test.each([
  ["a line that is not a sum", `${sums}not a sum\n`],
  ["a path, not a file name", `${"c".repeat(64)}  ../host.tar.gz\n`],
  [
    "a name twice",
    `${sums}${"c".repeat(64)}  YourTerms-Setup-2027.1.3-x64.exe\n`,
  ],
  ["no last newline", sums.trimEnd()],
  ["lines ending in CRLF", sums.replaceAll("\n", "\r\n")],
  ["lines ending in CR", sums.replaceAll("\n", "\r")],
])("refuses a signed list with %s", (_, list) => {
  const signature = sign("latest", list, "yourterms-latest");
  expect(() =>
    readSignedSums("latest", Buffer.from(list), { notes: "", signature }),
  ).toThrow(/SHA256SUMS:/);
});

// The release gate (scripts/release.py) writes the list the keys sign, over the files as they are
// published; what it writes, the updaters must read, so the two agree on the format.
test("reads the list the release gate writes", () => {
  const folder = join(dir, "release");
  const names = [
    "YourTerms-2027.1.3-arm64.dmg",
    "YourTerms-2027.1.3-full.nupkg",
    "YourTerms-2027.1.3-mac-arm64.zip",
    "YourTerms-2027.1.3-x64-RELEASES",
    "YourTerms-Setup-2027.1.3-x64.exe",
    "yourterms-host-2027.1.3-linux-x64.tar.gz",
  ];
  mkdirSync(folder, { recursive: true });
  for (const name of names)
    writeFileSync(join(folder, name), `${name} as built`);
  const scripts = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../../scripts",
  );
  const python = process.platform === "win32" ? "python" : "python3";
  execFileSync(python, [
    "-c",
    "import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); import release; release.write_sums(Path(sys.argv[2]), list(release.release_files('2027.1.3')))",
    scripts,
    folder,
  ]);
  const list = readFileSync(join(folder, "SHA256SUMS"));
  const signature = sign("latest", list.toString(), "yourterms-latest");
  expect(
    [...readSignedSums("latest", list, { notes: "", signature })].map(
      ([name]) => name,
    ),
  ).toEqual(names);
});
