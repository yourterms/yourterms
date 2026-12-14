import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { copyName, inFolder } from "./files.ts";

// The agent names its files, so a name must become one the system accepts (Windows' rules:
// https://learn.microsoft.com/windows/win32/fileio/naming-a-file) and never reach another folder.
describe("a copy's name", () => {
  test.each([
    ["report.pdf", "linux", "report.pdf"],
    ["../../etc/passwd", "linux", "passwd"],
    ["a\\b.txt", "linux", "a\\b.txt"],
    ["..", "linux", null],
    ["a\\..\\b.txt", "win32", "b.txt"],
    ['what? "draft": v2.docx', "win32", "what_ _draft__ v2.docx"],
    ["con.txt", "win32", "_con.txt"],
    ["LPT1", "win32", "_LPT1"],
    ["notes.txt:secret", "win32", "notes.txt_secret"],
    ["memo. . ", "win32", "memo"],
    ["...", "win32", null],
  ] as const)("%s on %s is %s", (name, platform, expected) => {
    expect(copyName(name, platform)).toBe(expected);
  });
});

describe("Show in folder's copy", () => {
  let folder = "";
  afterEach(() => rmSync(folder, { recursive: true, force: true }));
  const fresh = () => {
    folder = mkdtempSync(join(tmpdir(), "files-test-"));
    return folder;
  };
  const bytes = new TextEncoder().encode("the accounts");

  test("is made once: the same bytes under the name are shown again", async () => {
    const dir = fresh();
    const first = await inFolder(dir, "a.txt", bytes, "linux");
    const second = await inFolder(dir, "a.txt", bytes, "linux");
    expect(second).toBe(first);
    expect(readdirSync(dir)).toEqual(["a.txt"]);
  });

  // Found by review: the whole file in the name's place was read, whatever its size or kind.
  test("takes the next name past another file, a larger one or a link to the same bytes", async () => {
    const dir = fresh();
    writeFileSync(join(dir, "a.txt"), "other bytes!");
    writeFileSync(join(dir, "elsewhere.txt"), bytes);
    symlinkSync(join(dir, "elsewhere.txt"), join(dir, "a (2).txt"));
    writeFileSync(join(dir, "a (3).txt"), "x".repeat(100_000));
    const file = await inFolder(dir, "a.txt", bytes, "linux");
    expect(file).toBe(join(dir, "a (4).txt"));
    expect(readFileSync(join(dir, "a (4).txt"), "utf8")).toBe("the accounts");
  });
});
