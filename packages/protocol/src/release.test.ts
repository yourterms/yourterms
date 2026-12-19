import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { RELEASE_SIGNATURE_NAMESPACE, readSignedSums } from "./release.ts";

// Throwaway keys, made and used by OpenSSH's ssh-keygen as the founder's signing command uses it,
// so the check is tested against the real tool's output.
const dir = mkdtempSync(join(tmpdir(), "release-test-"));
afterAll(() => rmSync(dir, { recursive: true }));

function newKey(name: string): string {
  execFileSync("ssh-keygen", [
    "-q",
    "-t",
    "ed25519",
    "-N",
    "",
    "-C",
    "test",
    "-f",
    join(dir, name),
  ]);
  return readFileSync(join(dir, `${name}.pub`), "utf8");
}

function sign(
  key: string,
  sums: string,
  namespace = RELEASE_SIGNATURE_NAMESPACE,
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

const releaseKey = newKey("release");
newKey("other");
const sums = `${"a".repeat(64)}  YourTerms-Setup-2027.1.3-x64.exe\n${"b".repeat(64)}  yourterms-host-2027.1.3-linux-x64.tar.gz\n`;
const bytes = Buffer.from(sums);

test("a list the release key signed gives each file's sum", () => {
  const read = readSignedSums(bytes, sign("release", sums), releaseKey);
  expect([...read]).toEqual([
    ["YourTerms-Setup-2027.1.3-x64.exe", "a".repeat(64)],
    ["yourterms-host-2027.1.3-linux-x64.tar.gz", "b".repeat(64)],
  ]);
});

test.each<[string, () => Parameters<typeof readSignedSums>]>([
  [
    "a changed list",
    () => [
      Buffer.from(sums.replace("a", "c")),
      sign("release", sums),
      releaseKey,
    ],
  ],
  ["another key's signature", () => [bytes, sign("other", sums), releaseKey]],
  [
    "the release key's signature in another namespace",
    () => [bytes, sign("release", sums, "file"), releaseKey],
  ],
  ["no release key", () => [bytes, sign("release", sums), ""]],
  [
    "a cut-off signature",
    () => [bytes, sign("release", sums).slice(0, 200), releaseKey],
  ],
])("refuses %s", (_, args) => {
  expect(() => readSignedSums(...args())).toThrow();
});

test.each([
  ["a line that is not a sum", `${sums}not a sum\n`],
  ["a path, not a file name", `${"c".repeat(64)}  ../host.tar.gz\n`],
  [
    "a name twice",
    `${sums}${"c".repeat(64)}  YourTerms-Setup-2027.1.3-x64.exe\n`,
  ],
  ["no last newline", sums.trimEnd()],
])("refuses a signed list with %s", (_, list) => {
  expect(() =>
    readSignedSums(Buffer.from(list), sign("release", list), releaseKey),
  ).toThrow(/SHA256SUMS:/);
});
