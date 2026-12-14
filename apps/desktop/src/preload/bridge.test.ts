import { expect, test } from "vitest";
import { opensAsProgram } from "./bridge.ts";

// Open with your default app would run these (the maintainer's rule: never a program, script or
// shortcut); a name without an extension may be one too.
test.each([
  ["setup.exe", true],
  ["Install.MSI", true],
  ["run.sh", true],
  ["shortcut.lnk", true],
  ["site.url", true],
  ["app.desktop", true],
  ["helper.ps1", true],
  ["Makefile", true],
  ["report.pdf", false],
  ["notes.md", false],
  ["photo.jpeg", false],
])("%s opens as a program: %s", (name, program) => {
  expect(opensAsProgram(name)).toBe(program);
});
