import { expect, test } from "vitest";
import { fixture } from "../viewer/fixtures/read.ts";
import {
  decodable,
  imageSize,
  type Thumbnail,
  thumbnailCache,
} from "./thumbnails.ts";

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(
    parts.flatMap((part) =>
      typeof part === "string" ? [...part].map((c) => c.charCodeAt(0)) : part,
    ),
  );
const be32 = (n: number) => [
  n >>> 24,
  (n >>> 16) & 255,
  (n >>> 8) & 255,
  n & 255,
];
const le16 = (n: number) => [n & 255, n >>> 8];
const le32 = (n: number) => [...le16(n & 0xffff), ...le16(n >>> 16)];

// A header is all a small file needs to declare a huge picture, so the size is read before any
// decoding, and one over the limit is never decoded (found by review).
test.each([
  ["JPEG", fixture("receipt.jpg"), { width: 520, height: 760 }],
  [
    "PNG",
    bytes(
      [0x89],
      "PNG\r\n",
      [0x1a, 0x0a],
      be32(13),
      "IHDR",
      be32(40_000),
      be32(30_000),
    ),
    { width: 40_000, height: 30_000 },
  ],
  ["GIF", bytes("GIF89a", le16(640), le16(480)), { width: 640, height: 480 }],
  [
    "BMP",
    bytes("BM", Array(16).fill(0), le32(800), le32(-600 >>> 0)),
    { width: 800, height: 600 },
  ],
  [
    "WebP (VP8X)",
    bytes(
      "RIFF",
      le32(30),
      "WEBPVP8X",
      le32(10),
      le32(0),
      [0x7f, 0x96, 0x98],
      [0x0f, 0x27, 0x00, 0],
    ),
    { width: 10_000_000, height: 10_000 },
  ],
  [
    "AVIF",
    bytes(
      be32(24),
      "ftypavif",
      Array(12).fill(0),
      be32(20),
      "ispe",
      be32(0),
      be32(3000),
      be32(2000),
    ),
    { width: 3000, height: 2000 },
  ],
  ["ICO", bytes([0, 0, 1, 0, 1, 0, 0, 0]), { width: 256, height: 256 }],
  ["text", bytes("hello world, not an image"), null],
])("%s declares its size", (_kind, image, size) => {
  expect(imageSize(image)).toEqual(size);
});

test("an image over 50 megapixels, or of unknown size, is not decoded", () => {
  expect(decodable(fixture("receipt.jpg"))).toBe(true);
  expect(
    decodable(
      bytes(
        [0x89],
        "PNG\r\n",
        [0x1a, 0x0a],
        be32(13),
        "IHDR",
        be32(10_000),
        be32(10_000),
      ),
    ),
  ).toBe(false);
  expect(decodable(bytes("not an image"))).toBe(false);
});

// Found by review: every thumbnail made stayed in memory for the window's session.
test("the cache keeps the latest used, lets go of the oldest's URL, and makes a failed read again", async () => {
  const released: string[] = [];
  const cache = thumbnailCache(2, (url) => released.push(url));
  const made: string[] = [];
  const make = (id: string, result?: Thumbnail | null) => () => {
    made.push(id);
    return Promise.resolve(result);
  };
  const shown = (url: string): Thumbnail => ({ url, ratio: 1 });
  await cache("a", make("a", shown("blob:a")));
  await cache("b", make("b", shown("blob:b")));
  await cache("a", make("a", shown("blob:a2")));
  await cache("c", make("c", shown("blob:c")));
  await Promise.resolve();
  expect(released).toEqual(["blob:b"]);
  expect(await cache("a", make("a"))).toEqual(shown("blob:a"));
  await cache("x", make("x", undefined));
  await cache("x", make("x", undefined));
  expect(made).toEqual(["a", "b", "c", "x", "x"]);
});
