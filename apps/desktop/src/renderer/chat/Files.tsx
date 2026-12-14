import type { AgentFile } from "@yourterms/protocol";
import {
  type ClipboardEvent,
  createContext,
  type DragEvent,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { Attachment } from "../attachments.ts";
import { IconButton } from "../IconButton.tsx";
import {
  CloseIcon,
  DownloadIcon,
  ErrorIcon,
  ForwardIcon,
  PaperclipIcon,
  Spinner,
} from "../icons.tsx";
import { type MessageKey, t } from "../messages.ts";
import { type Family, familyOf, showsAsImage } from "../viewer/kinds.ts";
import { type SentFile, type Shared, useOpenFile } from "../viewer/store.ts";
import { type Thumbnail, thumbnailCache, thumbnailOf } from "./thumbnails.ts";

// Files in an agent's chat, as Slack shows them:
// in the composer, a thumbnail for each image and a card for any other file, each with Remove; in a
// message, the same thumbnails and cards, which open the file in the viewer (viewer/FileViewer.tsx)
// on a click or Enter, a card with Download as the pointer rests on it. Files are uploaded from this
// computer into the agent's /workspace:
// Add files, a drop on the composer, or a paste.

/**
 * Share file… (chat/Forward.tsx), which opens the dialog for a file; only the agents view has
 * it, not the preview.
 */
export const ShareFile = createContext<
  ((file: SentFile, opener: HTMLElement | null) => void) | null
>(null);

/** A file's bytes as `file/read` returned them, or why they could not be read. */
export type FileRead =
  | { file: AgentFile; bytes: Uint8Array }
  | { error: MessageKey };

/** A file's bytes in base64, for `file/upload`. */
export function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = reader.result as string;
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function fromBase64(data: string): Uint8Array {
  const text = atob(data);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

const byteFormat = new Intl.NumberFormat(undefined, {
  style: "unit",
  unit: "byte",
  unitDisplay: "long",
});
const kilobyteFormat = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 0,
});
const megabyteFormat = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 1,
});

// "41 bytes", "24 KB", "1.2 MB": KB and MB of 1024, as the protocol's limits are counted, and
// spelled as the limits are everywhere in the catalogue.
export function formatSize(bytes: number): string {
  if (bytes < 1024) return byteFormat.format(bytes);
  if (bytes < 1024 * 1024)
    return t("file.kilobytes", { size: kilobyteFormat.format(bytes / 1024) });
  return t("file.megabytes", {
    size: megabyteFormat.format(bytes / 1024 / 1024),
  });
}

/** A file's kind as its extension says, such as PDF, or File without one. */
export function kindOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1
    ? name.slice(dot + 1).toUpperCase()
    : t("file.kind");
}

/** A file's type, and its size once known: "PDF · 48 KB", or "PDF" for a record without it. */
export function fileLine(file: { name: string; size?: number }): string {
  return file.size === undefined
    ? kindOf(file.name)
    : `${kindOf(file.name)} · ${formatSize(file.size)}`;
}

/** Saves the bytes through the system's save dialog, under the file's name. */
export function save(file: AgentFile, bytes: Uint8Array) {
  const url = URL.createObjectURL(
    new Blob([bytes as Uint8Array<ArrayBuffer>], { type: file.mediaType }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.click();
  // The download has taken the bytes by then.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Why a file could not be read for an action, and the host's reason; a lost host can be tried again. */
export function FileError({
  error,
}: {
  error: { failed: MessageKey; reason: MessageKey | null } | null;
}) {
  return (
    <span role="status" className="text-small">
      {error && (
        <span className="inline-flex items-center gap-1 text-error-fg">
          <ErrorIcon />
          {t(error.failed)} {error.reason && t(error.reason)}
          {/* The control stays, so a loss of the host can be tried again. */}
          {(error.reason === "host.notConnected" ||
            error.reason === "host.noAnswer") &&
            ` ${t("file.tryAgain")}`}
        </span>
      )}
    </span>
  );
}

/** Add files: the system's file picker, for any number of files. */
export function AddFiles({ onAdd }: { onAdd: (files: File[]) => void }) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <IconButton
        label={t("attach.add")}
        onClick={() => picker.current?.click()}
      >
        <PaperclipIcon />
      </IconButton>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          onAdd([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
    </>
  );
}

/**
 * Files dropped on the composer, or pasted into its editor, are added; `over` while files are
 * dragged over it, kept while the pointer crosses its chips and editor.
 */
export function useFileDrop(attach: Attachments | undefined) {
  const [over, setOver] = useState(false);
  return {
    over,
    handlers: {
      onDragOver(event: DragEvent) {
        if (!attach || !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setOver(true);
      },
      onDragLeave(event: DragEvent) {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          setOver(false);
      },
      onDrop(event: DragEvent) {
        setOver(false);
        if (!attach) return;
        event.preventDefault();
        attach.onAdd([...event.dataTransfer.files]);
      },
    },
    /** For the editor: a paste that holds files adds them, and pastes no text. */
    onPaste(event: ClipboardEvent) {
      if (!attach || event.clipboardData.files.length === 0) return;
      event.preventDefault();
      attach.onAdd(
        pasteNames(
          [...event.clipboardData.files],
          attach.attachments.map((chip) => chip.name),
        ),
      );
    },
  };
}

/**
 * A pasted screenshot is always named image.png, and a file named as one in the draft replaces it,
 * so one whose name the draft or the paste already has is named image 2.png, and so on, past every
 * name the paste brings.
 */
export function pasteNames(files: File[], draft: string[]): File[] {
  const taken = new Set([...draft, ...files.map((file) => file.name)]);
  let seen = false;
  return files.map((file) => {
    if (file.name !== "image.png") return file;
    // The first screenshot keeps its name unless the draft has it.
    if (!seen && !draft.includes(file.name)) {
      seen = true;
      return file;
    }
    seen = true;
    let n = 2;
    while (taken.has(`image ${n}.png`)) n++;
    taken.add(`image ${n}.png`);
    return new File([file], `image ${n}.png`, { type: file.type });
  });
}

/** The draft's files, and adding and removing them. */
export type Attachments = {
  attachments: Attachment[];
  onAdd: (files: File[]) => void;
  onRemove: (id: string) => void;
};

/**
 * The composer's files, above the editor: an image as its thumbnail, any other file as a card with
 * its name, type and size; each with Remove, on a hover or focus; uploading, or failed with why.
 */
export function AttachmentChips({ attachments, onRemove }: Attachments) {
  if (attachments.length === 0) return null;
  return (
    // After two rows the list scrolls, so the editor and Send stay in reach.
    <ul
      aria-label={t("attach.list")}
      className="flex max-h-[148px] flex-wrap gap-2 overflow-y-auto px-3 pt-3"
    >
      {attachments.map((chip) => (
        <li key={chip.id} className="group/chip relative">
          {"file" in chip &&
          chip.file !== undefined &&
          showsAsImage(chip.name) ? (
            <ImageChip chip={chip} image={chip.file} />
          ) : (
            <FileChip chip={chip} />
          )}
          <button
            type="button"
            aria-label={t("attach.remove", { name: chip.name })}
            title={t("attach.remove", { name: chip.name })}
            onClick={() => onRemove(chip.id)}
            className={`-top-1.5 -end-1.5 absolute grid size-5 place-items-center rounded-full border-2 border-card bg-fg text-window transition-opacity duration-100 hover:opacity-80 focus-visible:opacity-100 group-hover/chip:opacity-100 [&>svg]:size-3 [&>svg]:stroke-[2.5] ${chip.state === "failed" ? "" : "opacity-0"}`}
          >
            <CloseIcon />
          </button>
        </li>
      ))}
    </ul>
  );
}

// A file in the composer that is not an image: its type icon, name, and its type and size, or that
// it uploads, or why it was not added.
function FileChip({ chip }: { chip: Attachment }) {
  const file =
    chip.state === "uploaded"
      ? chip.uploaded
      : "file" in chip
        ? chip.file
        : undefined;
  const line =
    chip.state === "failed"
      ? t(chip.error)
      : chip.state === "uploading"
        ? t("attach.uploading")
        : fileLine({ name: chip.name, size: file?.size });
  return (
    <div
      title={chip.name}
      className={`flex h-14 w-60 items-center gap-2.5 rounded-lg border p-2 pe-3 ${chip.state === "failed" ? "border-error-edge bg-error-bg" : "border-line bg-card"}`}
    >
      <span className="relative">
        <FileTypeIcon
          name={chip.name}
          mediaType={(file instanceof File ? file.type : file?.mediaType) ?? ""}
        />
        {chip.state === "uploading" && <Busy />}
      </span>
      <span className="grid min-w-0">
        <span className="truncate font-medium text-ui">{chip.name}</span>
        <span
          className={`flex min-w-0 items-center gap-1 text-small ${chip.state === "failed" ? "text-error-fg" : "text-fg-2"}`}
        >
          {chip.state === "failed" && <ErrorIcon />}
          <span className="truncate">{line}</span>
        </span>
      </span>
    </div>
  );
}

// An image in the composer: its thumbnail, or its card when it cannot have one.
function ImageChip({ chip, image }: { chip: Attachment; image: File }) {
  const thumbnail = useLocalThumbnail(image);
  if (thumbnail === null) return <FileChip chip={chip} />;
  const { name } = chip;
  const uploading = chip.state === "uploading";
  return (
    <span
      title={name}
      className="relative block size-14 overflow-hidden rounded-lg border border-line bg-sunk"
    >
      {thumbnail && (
        <img
          src={thumbnail.url}
          alt={name}
          draggable={false}
          className="size-full object-cover"
        />
      )}
      {(uploading || thumbnail === undefined) && <Busy />}
    </span>
  );
}

// A turning spinner over a thumbnail or a type icon while it uploads or is drawn.
function Busy() {
  return (
    <span className="absolute inset-0 grid place-items-center rounded-[inherit] bg-card/70 text-fg">
      <Spinner />
    </span>
  );
}

/**
 * The files of a message, under its words: the images first, as thumbnails, then a card for each
 * other file; each opens in the viewer.
 */
export function SentFiles({
  files,
  shared,
  onRead,
}: {
  files: SentFile[];
  /** Who shared them and when, for the viewer's header. */
  shared: Shared;
  onRead: (fileId: string) => Promise<FileRead>;
}) {
  const images = files.filter((file) => showsAsImage(file.name));
  const others = files.filter((file) => !showsAsImage(file.name));
  return (
    <ul aria-label={t("attach.sent")} className="flex flex-wrap gap-2">
      {images.map((file) => (
        <li key={file.id}>
          <ImageThumbnail file={file} shared={shared} onRead={onRead} />
        </li>
      ))}
      {others.map((file) => (
        <li key={file.id} className="flex basis-full">
          <FileCard file={file} shared={shared} onRead={onRead} />
        </li>
      ))}
    </ul>
  );
}

// An image in a message: its thumbnail 160 px high, as wide as its shape, between 96 and 320 px; an
// image that cannot be drawn shows as a card instead.
function ImageThumbnail({
  file,
  shared,
  onRead,
}: {
  file: SentFile;
  shared: Shared;
  onRead: (fileId: string) => Promise<FileRead>;
}) {
  const open = useOpenFile(onRead, shared);
  const thumbnail = useSentThumbnail(file, onRead);
  if (thumbnail === null)
    return <FileCard file={file} shared={shared} onRead={onRead} />;
  return (
    <button
      type="button"
      aria-label={t("file.open", { name: file.name })}
      title={file.name}
      data-file-id={file.id}
      onClick={(event) => open(file, event.currentTarget)}
      className="control relative block h-40 overflow-hidden rounded-lg border border-line bg-sunk after:absolute after:inset-0 after:rounded-[inherit] after:transition-colors after:duration-100 hover:after:bg-[rgb(0_0_0/0.06)] active:after:bg-[rgb(0_0_0/0.12)]"
      style={{
        width: thumbnail
          ? Math.round(Math.min(320, Math.max(96, 160 * thumbnail.ratio)))
          : 160,
      }}
    >
      {thumbnail ? (
        <img
          src={thumbnail.url}
          alt=""
          draggable={false}
          className="size-full object-cover"
        />
      ) : (
        <Busy />
      )}
    </button>
  );
}

/**
 * A file in a message: its type icon, name, type and size; a click or Enter opens it in the viewer,
 * and Share file… and Download show as the pointer rests on it, or as one has focus, as Slack's
 * file's actions.
 */
function FileCard({
  file,
  shared,
  onRead,
}: {
  file: SentFile;
  shared: Shared;
  onRead: (fileId: string) => Promise<FileRead>;
}) {
  const open = useOpenFile(onRead, shared);
  const share = useContext(ShareFile);
  const [downloading, setDownloading] = useState(false);
  const [failed, setFailed] = useState<MessageKey | null>(null);
  async function download() {
    if (downloading) return;
    setDownloading(true);
    setFailed(null);
    const read = await onRead(file.id);
    if ("error" in read) setFailed(read.error);
    else save(read.file, read.bytes);
    setDownloading(false);
  }
  return (
    <div className="group/card grid w-[min(360px,100%)] gap-1">
      <div className="relative">
        <button
          type="button"
          aria-label={t("file.open", { name: file.name })}
          title={file.name}
          data-file-id={file.id}
          onClick={(event) => open(file, event.currentTarget)}
          className={`control flex w-full items-center gap-3 rounded-lg border border-line bg-card p-2 text-start transition-colors duration-100 hover:border-line-strong hover:bg-hover ${share ? "pe-19" : "pe-11"}`}
        >
          <FileTypeIcon name={file.name} mediaType={file.mediaType ?? ""} />
          <span className="grid min-w-0">
            <span className="truncate font-medium text-ui">{file.name}</span>
            <span className="truncate text-fg-2 text-small">
              {fileLine(file)}
            </span>
          </span>
        </button>
        <div
          className={`-translate-y-1/2 absolute end-2 top-1/2 flex gap-1 transition-opacity duration-100 focus-within:opacity-100 group-hover/card:opacity-100 ${downloading ? "" : "opacity-0"}`}
        >
          {share && (
            <IconButton
              label={t("share.fileNamed", { name: file.name })}
              onClick={(event) => share(file, event.currentTarget)}
              className="bg-card"
            >
              <ForwardIcon />
            </IconButton>
          )}
          <IconButton
            label={t("file.download", { name: file.name })}
            aria-disabled={downloading}
            onClick={download}
            className="bg-card"
          >
            {downloading ? <Spinner /> : <DownloadIcon />}
          </IconButton>
        </div>
      </div>
      <FileError
        error={failed && { failed: "file.downloadFailed", reason: failed }}
      />
    </div>
  );
}

// Sent files' thumbnails, by their IDs, the 100 latest shown kept for the window's session.
const sentThumbnails = thumbnailCache(100, URL.revokeObjectURL);

/**
 * The thumbnail of a sent image: undefined while it is made, null when it cannot be (over the
 * size limit, or broken).
 */
function useSentThumbnail(
  file: SentFile,
  onRead: (fileId: string) => Promise<FileRead>,
): Thumbnail | null | undefined {
  const [thumbnail, setThumbnail] = useState<Thumbnail | null | undefined>(
    undefined,
  );
  useEffect(() => {
    let gone = false;
    void sentThumbnails(file.id, async () => {
      const read = await onRead(file.id);
      // A read that failed, such as while the host is away, is tried again on the next showing.
      if ("error" in read) return undefined;
      return thumbnailOf(read.bytes, read.file.mediaType);
    }).then((made) => {
      if (!gone) setThumbnail(made === undefined ? null : made);
    });
    return () => {
      gone = true;
    };
  }, [file.id, onRead]);
  return thumbnail;
}

/** The thumbnail of a file in the composer, let go of when its chip goes. */
function useLocalThumbnail(file: File): Thumbnail | null | undefined {
  const [thumbnail, setThumbnail] = useState<Thumbnail | null | undefined>(
    undefined,
  );
  useEffect(() => {
    let gone = false;
    let made: Thumbnail | null = null;
    void file
      .arrayBuffer()
      .then((buffer) => thumbnailOf(new Uint8Array(buffer), file.type))
      .then((done) => {
        made = done;
        if (gone && done) URL.revokeObjectURL(done.url);
        else setThumbnail(done);
      });
    return () => {
      gone = true;
      if (made) URL.revokeObjectURL(made.url);
    };
  }, [file]);
  return thumbnail;
}

/** A file's type as an icon on a tile: 40 px in a card, 64 px `large` in the viewer. */
export function FileTypeIcon({
  name,
  mediaType,
  large = false,
}: {
  name: string;
  mediaType: string;
  large?: boolean;
}) {
  return (
    <span
      className={`grid flex-none place-items-center border border-line bg-sunk text-fg-2 ${large ? "size-16 rounded-xl [&>svg]:size-8" : "size-10 rounded-lg [&>svg]:size-5"}`}
    >
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        className="fill-none stroke-current stroke-[1.5] [stroke-linecap:round] [stroke-linejoin:round]"
      >
        {glyphs[familyOf(name, mediaType)]}
      </svg>
    </span>
  );
}

const page =
  "M13.5 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8.5z M13.5 3.5v5h5";

const glyphs: Record<Family, ReactNode> = {
  file: <path d={page} />,
  pdf: (
    <>
      <path d={page} />
      <text
        x="12"
        y="17.5"
        textAnchor="middle"
        fontSize="5.5"
        fontWeight="700"
        className="fill-current stroke-none font-sans"
      >
        PDF
      </text>
    </>
  ),
  doc: <path d={`${page} M9 12.5h6M9 15.5h6M9 18h3.5`} />,
  text: <path d="M5 6.5h14M5 10.5h14M5 14.5h14M5 18.5h8.5" />,
  code: <path d="M9 7.5 4.5 12 9 16.5M15 7.5l4.5 4.5-4.5 4.5" />,
  sheet: (
    <>
      <rect x="4" y="4.5" width="16" height="15" rx="2" />
      <path d="M4 9.5h16M4 14.5h16M10 4.5v15" />
    </>
  ),
  slides: (
    <>
      <rect x="3.5" y="4.5" width="17" height="11.5" rx="1.5" />
      <path d="M12 16v3.5M8.5 19.5h7" />
    </>
  ),
  image: (
    <>
      <rect x="4" y="4.5" width="16" height="15" rx="2" />
      <circle cx="9" cy="9.5" r="1.5" />
      <path d="M20 15.5l-4.5-4.5L6 19.5" />
    </>
  ),
  archive: (
    <>
      <rect x="5" y="3.5" width="14" height="17" rx="2" />
      <path d="M12 3.5v1.5M12 7v1.5M12 10.5V12" />
      <rect x="10.5" y="13.5" width="3" height="3.5" rx="0.75" />
    </>
  ),
  audio: (
    <>
      <path d="M9.5 17V6l9-2v11" />
      <circle cx="7.5" cy="17" r="2" />
      <circle cx="16.5" cy="15" r="2" />
    </>
  ),
  mail: (
    <>
      <rect x="3.5" y="5.5" width="17" height="13" rx="2" />
      <path d="M4 7l8 6 8-6" />
    </>
  ),
  video: (
    <>
      <rect x="3.5" y="6" width="12" height="12" rx="2" />
      <path d="M15.5 10.5l5-3v9l-5-3" />
    </>
  ),
};
