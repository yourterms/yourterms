import { expect, test } from "vitest";
import { ariaKeys } from "./IconButton.tsx";

test("a shortcut is written for aria-keyshortcuts with the modifier's own name", () => {
  expect(ariaKeys("T")).toBe("T");
  expect(ariaKeys("Ctrl+C")).toBe("Control+C");
  expect(ariaKeys("⌘C")).toBe("Meta+C");
});
