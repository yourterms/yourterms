import { describe, expect, it } from "vitest";
import { isWebLink } from "./links.ts";

// A reply's link goes to shell.openExternal, which hands any scheme to the operating system.
describe("isWebLink", () => {
  it.each([
    ["https://example.com/a?b#c", true],
    ["http://example.com", true],
    ["HTTPS://EXAMPLE.COM", true],
    ["file:///etc/passwd", false],
    ["javascript:alert(1)", false],
    ["mailto:someone@example.com", false],
    ["vscode://file/tmp", false],
    ["https-evil://example.com", false],
    ["//example.com", false],
    ["not a url", false],
  ])("%s -> %s", (url, allowed) => {
    expect(isWebLink(url)).toBe(allowed);
  });
});
