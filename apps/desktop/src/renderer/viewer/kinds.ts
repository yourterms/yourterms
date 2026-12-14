// What a file is, from its name, its media type and its first bytes: which preview shows it
// (images, PDF, plain text and Markdown for now; every other type opens the viewer without a
// preview, and more types follow once these four work well, so adding one then takes little
// work), and which type icon its card shows. A file's name and media
// type are the agent's or the member's words, so nothing here trusts them: they only choose a
// preview, and each preview reads the bytes as data.

/** The previews the viewer has; a new one is a name here, its extensions below and its view. */
export type Preview = "pdf" | "image" | "text" | "markdown";

/** The type icon of a file's card. */
export type Family =
  | "pdf"
  | "image"
  | "text"
  | "code"
  | "sheet"
  | "doc"
  | "slides"
  | "archive"
  | "audio"
  | "video"
  | "mail"
  | "file";

const extensions = (list: string) => list.split(" ");

const families: [Family, string[]][] = [
  ["pdf", ["pdf"]],
  [
    "image",
    extensions("png jpg jpeg gif webp bmp avif ico heic heif tif tiff svg"),
  ],
  ["text", extensions("txt text md markdown log rtf")],
  [
    "code",
    extensions(
      "json jsonl xml xbrl xsd xsl yaml yml toml ini cfg conf env html htm css js mjs cjs ts tsx jsx py rb go rs java c h cpp cs php sh bash zsh ps1 bat sql r tex bib",
    ),
  ],
  ["sheet", extensions("csv tsv xlsx xlsm xlsb xls ods numbers")],
  ["doc", extensions("doc docx docm odt pages")],
  ["slides", extensions("ppt pptx odp key")],
  ["archive", extensions("zip 7z rar gz tgz bz2 xz tar")],
  ["audio", extensions("mp3 wav m4a aac ogg oga flac opus")],
  ["video", extensions("mp4 m4v mov avi mkv webm wmv")],
  ["mail", extensions("eml msg mbox")],
];

// Shown as text whatever their bytes: plain text, logs and code, HTML and SVG as their source (never
// rendered), and Belgian bank and filing formats (CODA `.cod`, CAMT.053 and XBRL as XML).
const textExtensions = new Set([
  ...extensions("txt text log csv tsv svg srt vtt cod coda mt940 sta"),
  ...(families.find(([family]) => family === "code")?.[1] ?? []),
]);

// A Map, so an extension such as `constructor` finds nothing rather than an object's own property.
const previews = new Map<string, Preview>([
  ["pdf", "pdf"],
  ["md", "markdown"],
  ["markdown", "markdown"],
  ...extensions("png jpg jpeg gif webp bmp avif ico").map(
    (each): [string, Preview] => [each, "image"],
  ),
]);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * The preview of the file named `name`, of media type `mediaType`, whose bytes start with `head`
 * (the first few KB are enough), or null for none: a file with an unknown name is text when its
 * bytes are text.
 */
export function previewOf(
  name: string,
  mediaType: string,
  head: Uint8Array,
): Preview | null {
  const extension = extensionOf(name);
  const known = previews.get(extension);
  if (known) return known;
  if (textExtensions.has(extension)) return "text";
  if (mediaType === "application/pdf") return "pdf";
  if (familyOf(name, mediaType) !== "file") return null;
  return looksLikeText(head) ? "text" : null;
}

/** Whether the file named `name` shows as an image, so its message and composer show a thumbnail. */
export function showsAsImage(name: string): boolean {
  return previews.get(extensionOf(name)) === "image";
}

/** The type icon for the file named `name`, by its extension, else its media type. */
export function familyOf(name: string, mediaType: string): Family {
  const extension = extensionOf(name);
  const found = families.find(([, list]) => list.includes(extension));
  if (found) return found[0];
  if (mediaType === "application/pdf") return "pdf";
  const kind = mediaType.split("/")[0];
  if (kind === "image" || kind === "audio" || kind === "video") return kind;
  return "file";
}

/** Bytes with no NUL and valid UTF-8 (or a UTF-16 byte order mark) read as text. */
function looksLikeText(head: Uint8Array): boolean {
  const sample = head.subarray(0, 8192);
  if (sample.length === 0) return true;
  if (
    (sample[0] === 0xff && sample[1] === 0xfe) ||
    (sample[0] === 0xfe && sample[1] === 0xff)
  )
    return true;
  if (sample.includes(0)) return false;
  try {
    // A sample cut inside a character is still text.
    new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * A text file's characters: UTF-8 or UTF-16 by its byte order mark, else UTF-8 when the bytes are
 * valid UTF-8, else Windows-1252, the Latin superset Belgian banks' CODA files and older exports use.
 */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}
