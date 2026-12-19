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
import { readSignedSums } from "./release.ts";
import releaseKey from "./release-key.json" with { type: "json" };

// Throwaway keys made by OpenSSH's ssh-keygen, and signatures made as the founder's signing
// command (`just release-sign`) makes them, so the check is tested against the real tool's output.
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

function sign(
  key: string,
  sums: string,
  namespace = "yourterms-release",
): string {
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

const theKey = newKey("release");
newKey("other");
// The built-in key is the throwaway one, as release-key.json holds the founder's.
beforeEach(() => {
  releaseKey.publicKey = theKey;
});

const sums = `${"a".repeat(64)}  YourTerms-Setup-2027.1.3-x64.exe\n${"b".repeat(64)}  yourterms-host-2027.1.3-linux-x64.tar.gz\n`;
const bytes = Buffer.from(sums);

test("a list the release key signed gives each file's sum", () => {
  expect([...readSignedSums(bytes, sign("release", sums))]).toEqual([
    ["YourTerms-Setup-2027.1.3-x64.exe", "a".repeat(64)],
    ["yourterms-host-2027.1.3-linux-x64.tar.gz", "b".repeat(64)],
  ]);
});

test.each<[string, () => Parameters<typeof readSignedSums>]>([
  [
    "a changed list",
    () => [Buffer.from(sums.replace("a", "c")), sign("release", sums)],
  ],
  ["another key's signature", () => [bytes, sign("other", sums)]],
  [
    "the release key's signature in another namespace",
    () => [bytes, sign("release", sums, "file")],
  ],
  ["a cut-off signature", () => [bytes, sign("release", sums).slice(0, 200)]],
])("refuses %s", (_, args) => {
  expect(() => readSignedSums(...args())).toThrow();
});

test("refuses every list while release-key.json holds no key", () => {
  const signature = sign("release", sums);
  releaseKey.publicKey = "";
  expect(() => readSignedSums(bytes, signature)).toThrow();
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
  expect(() =>
    readSignedSums(Buffer.from(list), sign("release", list)),
  ).toThrow(/SHA256SUMS:/);
});

// The release gate (scripts/release.py) writes the list the founder signs; what it writes, the
// updaters must read, so the two agree on the format.
test("reads the list the release gate collects and the founder signs", () => {
  const root = join(dir, "checkout");
  const built = {
    "YourTerms-Setup-2027.1.3-x64.exe": "apps/desktop/out",
    "yourterms-host-2027.1.3-linux-x64.tar.gz": "apps/runner/out",
  };
  for (const [name, folder] of Object.entries(built)) {
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, folder, name), `${name} as built`);
  }
  const gate = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../../scripts/release.py",
  );
  const python = process.platform === "win32" ? "python" : "python3";
  execFileSync(python, [gate, "collect", "v2027.1.3"], { cwd: root });
  const list = readFileSync(join(root, "release", "SHA256SUMS"));
  expect(
    [...readSignedSums(list, sign("release", list.toString()))].map(
      ([name]) => name,
    ),
  ).toEqual(Object.keys(built));
});
