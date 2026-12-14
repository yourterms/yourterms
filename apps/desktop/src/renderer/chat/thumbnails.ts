// Images in messages and the composer as small thumbnails (Files.tsx), and the size limit the viewer
// shares (ImageView.tsx, pdf.ts). An image's bytes are the agent's or the member's, and a small file
// can declare a huge picture, so its size is read from its header before anything decodes it, and
// one over the limit is never decoded. Thumbnails are made one at a time, at most 640 px on their
// longer side, and the window keeps a bounded number of them, letting go of the oldest.

/** The most pixels an image may have to be decoded: 50 megapixels, a large phone photo's size. */
export const MAX_PIXELS = 50 * 1024 * 1024;

/** A thumbnail's `blob:` URL, and its width over its height. */
export type Thumbnail = { url: string; ratio: number };

const ascii = (bytes: Uint8Array, at: number, text: string) =>
  [...text].every((char, i) => bytes[at + i] === char.charCodeAt(0));

/**
 * An image's width and height as its header declares them, for PNG, JPEG, GIF, WebP, BMP, ICO and
 * AVIF; null for bytes it cannot read them from.
 */
export function imageSize(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = (width: number, height: number) =>
    width > 0 && height > 0 ? { width, height } : null;
  try {
    if (ascii(bytes, 1, "PNG"))
      return size(view.getUint32(16), view.getUint32(20));
    if (ascii(bytes, 0, "GIF8"))
      return size(view.getUint16(6, true), view.getUint16(8, true));
    if (ascii(bytes, 0, "BM"))
      return size(view.getInt32(18, true), Math.abs(view.getInt32(22, true)));
    if (ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WEBP"))
      return webpSize(bytes, view);
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegSize(bytes, view);
    if (view.getUint32(0) === 0x00000100)
      return size(bytes[6] || 256, bytes[7] || 256);
    if (ascii(bytes, 4, "ftyp")) return avifSize(bytes, view);
  } catch {
    // A header cut short: unknown.
  }
  return null;
}

function webpSize(bytes: Uint8Array, view: DataView) {
  if (ascii(bytes, 12, "VP8 "))
    return {
      width: view.getUint16(26, true) & 0x3fff,
      height: view.getUint16(28, true) & 0x3fff,
    };
  if (ascii(bytes, 12, "VP8L")) {
    const bits = view.getUint32(21, true);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (ascii(bytes, 12, "VP8X"))
    return {
      width: (view.getUint32(24, true) & 0xffffff) + 1,
      height: (view.getUint32(27, true) & 0xffffff) + 1,
    };
  return null;
}

// The first frame header (SOF0 to SOF15, not DHT, JPG or DAC) after the markers before it.
function jpegSize(bytes: Uint8Array, view: DataView) {
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    )
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
    at += 2 + view.getUint16(at + 2);
  }
  return null;
}

// The largest `ispe` (image spatial extents) box: a grid image declares its tiles' and its own.
function avifSize(bytes: Uint8Array, view: DataView) {
  let found: { width: number; height: number } | null = null;
  const end = Math.min(bytes.length - 16, 1 << 16);
  for (let at = 0; at <= end; at++)
    if (ascii(bytes, at, "ispe")) {
      const width = view.getUint32(at + 8);
      const height = view.getUint32(at + 12);
      if (!found || width * height > found.width * found.height)
        found = { width, height };
    }
  return found;
}

/** Whether an image's header declares it small enough to decode. */
export function decodable(bytes: Uint8Array): boolean {
  const size = imageSize(bytes);
  return size !== null && size.width * size.height <= MAX_PIXELS;
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * A thumbnail of the image, made after the ones asked for before it; null for an image over the
 * limit, or one Chromium cannot decode.
 */
export function thumbnailOf(bytes: Uint8Array, type: string) {
  const made = queue.then(async (): Promise<Thumbnail | null> => {
    const size = imageSize(bytes);
    if (size === null || size.width * size.height > MAX_PIXELS) return null;
    const scale = Math.min(1, 640 / Math.max(size.width, size.height));
    try {
      const bitmap = await createImageBitmap(
        new Blob([bytes as Uint8Array<ArrayBuffer>], { type }),
        {
          resizeWidth: Math.max(1, Math.round(size.width * scale)),
          resizeHeight: Math.max(1, Math.round(size.height * scale)),
          resizeQuality: "medium",
        },
      );
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
      bitmap.close();
      const blob = await canvas.convertToBlob({ type: "image/webp" });
      return {
        url: URL.createObjectURL(blob),
        ratio: canvas.width / canvas.height,
      };
    } catch {
      // A broken image: the file shows as a card.
      return null;
    }
  });
  queue = made;
  return made;
}

/**
 * The thumbnails of sent files by their IDs, the `limit` latest used kept; `release` lets go of an
 * older one's URL. A thumbnail that resolves undefined (its file could not be read now) is made
 * again the next time it is asked for.
 */
export function thumbnailCache(limit: number, release: (url: string) => void) {
  const kept = new Map<string, Promise<Thumbnail | null | undefined>>();
  return (
    id: string,
    make: () => Promise<Thumbnail | null | undefined>,
  ): Promise<Thumbnail | null | undefined> => {
    const known = kept.get(id);
    kept.delete(id);
    const entry =
      known ??
      make().then((made) => {
        if (made === undefined && kept.get(id) === entry) kept.delete(id);
        return made;
      });
    kept.set(id, entry);
    for (const [oldest, old] of kept) {
      if (kept.size <= limit) break;
      kept.delete(oldest);
      void old.then((made) => made && release(made.url));
    }
    return entry;
  };
}
