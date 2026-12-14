import { expect, test } from "vitest";
import { fileLine, pasteNames } from "./Files.tsx";

const png = (name: string) => new File(["x"], name, { type: "image/png" });

// Found by review: with image.png in the draft, a paste of image.png and image 2.png named both
// image 2.png, so one replaced the other.
test.each([
  [["image.png"], ["image.png", "image 2.png"], ["image 3.png", "image 2.png"]],
  [[], ["image.png", "image.png"], ["image.png", "image 2.png"]],
  [["image.png", "image 2.png"], ["image.png"], ["image 3.png"]],
  [[], ["report.png"], ["report.png"]],
])("with %j in the draft, a paste of %j adds %j", (draft, pasted, added) => {
  expect(pasteNames(pasted.map(png), draft).map((file) => file.name)).toEqual(
    added,
  );
});

// Found by review: a send saved before the window kept a file's whole record holds only its ID and
// name, and its card showed "NaN MB"; it shows the type until the turn brings the size.
test.each([
  [{ name: "accounts.pdf", size: 49_596 }, "PDF · 48 KB"],
  [{ name: "accounts.pdf" }, "PDF"],
])("%j reads %s", (file, line) => {
  expect(fileLine(file)).toBe(line);
});
