import { describe, expect, test } from "vitest";
import { fixture } from "./fixtures/read.ts";
import { decodeText, familyOf, previewOf } from "./kinds.ts";

const text = (value: string) => new TextEncoder().encode(value);

describe("which preview shows a file", () => {
  test.each([
    [
      "annual-accounts.pdf",
      "application/pdf",
      fixture("annual-accounts.pdf"),
      "pdf",
    ],
    ["receipt.jpg", "image/jpeg", fixture("receipt.jpg"), "image"],
    ["vat-notes.md", "text/markdown", fixture("vat-notes.md"), "markdown"],
    ["statement.cod", "application/octet-stream", text("0000006"), "text"],
    // HTML and SVG show as their source, never rendered.
    ["page.html", "text/html", text("<script>x()</script>"), "text"],
    ["logo.svg", "image/svg+xml", text("<svg onload='x()'/>"), "text"],
    // No preview yet, whatever the bytes say: office files, mail, sound, archives, HEIC. More
    // types follow once the first four work well.
    ["offer.docx", "", new Uint8Array([80, 75, 3, 4]), null],
    ["vat-return.xlsx", "", new Uint8Array([80, 75, 3, 4]), null],
    ["mail.eml", "message/rfc822", text("From: a@b"), null],
    ["memo.mp3", "audio/mpeg", new Uint8Array([73, 68, 51, 0]), null],
    ["photo.heic", "image/heic", new Uint8Array([0, 0, 0, 24]), null],
    // Found by review: an extension named as an object's property crashed the viewer.
    ["notes.constructor", "", text("Plain words"), "text"],
    ["x.__proto__", "", new Uint8Array([0, 1]), null],
    // An unknown name is text when its bytes are, and nothing otherwise.
    ["README", "", text("Plain words"), "text"],
    ["blob.bin", "", new Uint8Array([0, 159, 146, 150]), null],
    // A PDF without its extension, by its media type.
    ["scan", "application/pdf", new Uint8Array([37, 80, 68, 70]), "pdf"],
  ])("%s with %s", (name, mediaType, head, preview) => {
    expect(previewOf(name, mediaType, head)).toBe(preview);
  });
});

test.each([
  ["Offer.DOCX", "", "doc"],
  ["figures.csv", "text/csv", "sheet"],
  ["clip", "video/mp4", "video"],
  ["notes", "application/octet-stream", "file"],
])("%s with %s has the %s icon", (name, mediaType, family) => {
  expect(familyOf(name, mediaType)).toBe(family);
});

describe("a text file's characters", () => {
  test("UTF-8 with or without its byte order mark", () => {
    expect(decodeText(text("Société"))).toBe("Société");
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, ...text("Ça")]))).toBe(
      "Ça",
    );
  });

  // A Belgian bank's CODA statement in Windows-1252: "société" with é as one byte.
  test("bytes that are not UTF-8 read as Windows-1252", () => {
    expect(
      decodeText(new Uint8Array([...text("soci"), 0xe9, ...text("t"), 0xe9])),
    ).toBe("société");
  });

  test("UTF-16 by its byte order mark", () => {
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x41, 0, 0xe9, 0]))).toBe(
      "Aé",
    );
  });
});
