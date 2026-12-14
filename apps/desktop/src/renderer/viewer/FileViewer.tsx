import * as Dialog from "@radix-ui/react-dialog";
import * as Menu from "@radix-ui/react-dropdown-menu";
import {
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type FileOpener, opensAsProgram } from "../../preload/bridge.ts";
import { Avatar } from "../Avatar.tsx";
import {
  type FileRead,
  FileTypeIcon,
  formatSize,
  kindOf,
  ShareFile,
  save,
} from "../chat/Files.tsx";
import { dayLabel } from "../chat/grouping.ts";
import { IconButton } from "../IconButton.tsx";
import {
  CloseIcon,
  DownloadIcon,
  ErrorIcon,
  FolderIcon,
  ForwardIcon,
  MoreIcon,
  Spinner,
} from "../icons.tsx";
import { dialogOverlay, primaryButton, secondaryButton } from "../look.ts";
import { messageTime } from "../Message.tsx";
import { menuContent, menuItem } from "../menu.ts";
import { type MessageKey, t } from "../messages.ts";
import { memberName } from "../profile.ts";
import { ImageView } from "./ImageView.tsx";
import { type Preview, previewOf } from "./kinds.ts";
import { PdfView } from "./PdfView.tsx";
import { type Keys, type PreviewProps, StateMessage } from "./parts.tsx";
import { type Opened, type Shared, viewer } from "./store.ts";
import { TextView } from "./TextView.tsx";

declare global {
  interface Window {
    /** Open with your default app and Show in folder, exposed by src/preload/preload.ts. */
    files: FileOpener;
  }
}

// The file viewer: a quick look at a file, as Slack's, with Slack's tools but no moving between a
// conversation's files. One dialog over the whole window, its scrim around it. The
// header says who shared the file, when and where, and its name; then Download, More (Open with
// your default app, Show in folder) and Close. Each preview brings its own tools: zoom for images
// and PDF, thumbnails and Find for PDF, Find for text, Copy text for Markdown. A file without a
// preview opens the same viewer with its type icon, name and size and the ways to open it
// elsewhere. Esc closes Find first, then the viewer; so do Close, a click on the scrim, or on the
// empty ground around an image or between PDF pages, never the end of a drag or a selection. Focus
// goes to the file once shown, and back to the card that opened it on closing. Typed letters do
// nothing here: only + = − 0 zoom, without Ctrl, so typing meant for the message box changes
// nothing.

/** The previews by type (`kinds.ts`): a new type is a line here. */
const previews: Record<Preview, (props: PreviewProps) => ReactNode> = {
  pdf: PdfView,
  image: ImageView,
  text: (props) => <TextView {...props} markdown={false} />,
  markdown: (props) => <TextView {...props} markdown />,
};

/** The viewer, mounted once in the window; it shows whichever file a card opened. */
export function FileViewerHost() {
  const opened = useSyncExternalStore(viewer.subscribe, viewer.opened);
  // While it is open the application menu's commands are disabled, then enabled again as they were.
  const open = opened !== null;
  useEffect(() => {
    if (!open) return;
    window.appMenu.suspend(true);
    return () => window.appMenu.suspend(false);
  }, [open]);
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) viewer.close();
      }}
    >
      {opened && <FileViewer key={opened.file.id} opened={opened} />}
    </Dialog.Root>
  );
}

function FileViewer({ opened }: { opened: Opened }) {
  const { read: readFile, shared, where, opener } = opened;
  const [read, setRead] = useState<FileRead | null>(null);
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reads the file again on each Try again (`attempt`)
  useEffect(() => {
    let gone = false;
    setRead(null);
    void readFile(opened.file.id).then((result) => {
      if (!gone) setRead(result);
    });
    return () => {
      gone = true;
    };
  }, [readFile, opened.file.id, attempt]);
  // The host's record once read; until then the message's, which may hold only the name.
  const file = read && "file" in read ? read.file : null;
  const name = file?.name ?? opened.file.name;
  const bytes = read && "bytes" in read ? read.bytes : null;

  // Opening a program, a script or a shortcut in the system's app would run it, so it is offered
  // Download and Show in folder only (the main process refuses it too).
  const program = opensAsProgram(name);

  const [notice, setNotice] = useState<MessageKey | null>(null);
  const keys: Keys = useRef(null);
  const onEscape: Keys = useRef(null);
  const download = () => {
    if (file && bytes) save(file, bytes);
  };
  const elsewhere = (how: "open" | "show", failed: MessageKey) => async () => {
    if (!bytes) return;
    const done = await window.files[how](name, bytes).catch(() => false);
    setNotice(done ? null : failed);
  };
  const openWith = elsewhere("open", "viewer.openFailed");
  const showInFolder = elsewhere("show", "viewer.showFailed");
  const close = () => viewer.close();
  const share = useContext(ShareFile);

  const fallback = (
    <>
      <button type="button" className={primaryButton} onClick={download}>
        <DownloadIcon />
        {t("viewer.download")}
      </button>
      <button
        type="button"
        className={secondaryButton}
        onClick={program ? showInFolder : openWith}
      >
        {t(program ? "viewer.showInFolder" : "viewer.openWith")}
      </button>
    </>
  );

  // A press on the scrim closes on its release, unless it moved, so a drag that began in the file
  // and ends outside never closes it.
  const scrimPress = useRef<{ x: number; y: number } | null>(null);
  return (
    <Dialog.Portal>
      <Dialog.Overlay
        onPointerDown={(event) => {
          scrimPress.current = { x: event.clientX, y: event.clientY };
        }}
        onPointerUp={(event) => {
          const start = scrimPress.current;
          scrimPress.current = null;
          if (
            start &&
            Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4
          )
            close();
        }}
        className={`${dialogOverlay} z-40`}
      />
      <Dialog.Content
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          // The preview takes focus once it shows (`useFocusOnShow`); until then the dialog holds it.
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          focusBack(opener, opened.file.id);
        }}
        onPointerDownOutside={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          if (onEscape.current?.(event)) event.preventDefault();
        }}
        onKeyDown={(event) => {
          // The app's own shortcuts (Ctrl+F's search, Ctrl+N, Ctrl+K, F10's menu) wait while the
          // viewer is open, so nothing changes behind it; the key's own action, such as Copy,
          // still happens.
          const native = event.nativeEvent;
          if (native.ctrlKey || native.metaKey || event.key === "F10")
            event.stopPropagation();
          if (!keys.current?.(native)) return;
          event.preventDefault();
          event.stopPropagation();
        }}
        className="fixed inset-x-12 inset-y-7 z-40 mx-auto flex max-w-[1280px] flex-col overflow-hidden rounded-xl border border-line bg-card text-fg shadow-xl outline-none data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in max-[900px]:inset-0 max-[900px]:rounded-none max-[900px]:border-0"
      >
        <Header
          name={name}
          shared={shared}
          where={where}
          ready={bytes !== null}
          program={program}
          onDownload={download}
          onShare={share && ((from: HTMLElement) => share(opened.file, from))}
          onOpenWith={openWith}
          onShowInFolder={showInFolder}
        />
        {notice && (
          <p
            role="alert"
            className="flex flex-none items-center gap-2 border-line border-b bg-error-bg px-4 py-1.5 text-ui"
          >
            <ErrorIcon />
            {t(notice)}
          </p>
        )}
        <div className="relative flex min-h-0 flex-1 flex-col bg-sunk">
          <Body
            read={read}
            onRetry={() => setAttempt((n) => n + 1)}
            keys={keys}
            onEscape={onEscape}
            onGroundClick={close}
            fallback={fallback}
          />
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  );
}

/**
 * Focus back on the card that opened the file; when that card is gone, such as a message on its way
 * that its turn replaced while the file was open, on a card of the same file, else on the message
 * box.
 */
function focusBack(opener: HTMLElement | null, fileId: string): void {
  const target = opener?.isConnected
    ? opener
    : (document.querySelector<HTMLElement>(
        `[data-file-id="${CSS.escape(fileId)}"]`,
      ) ?? document.querySelector<HTMLElement>("main textarea"));
  target?.focus();
}

// What the body shows: a spinner while the file loads, why it could not be read, its preview, or
// the file without one.
function Body({
  read,
  onRetry,
  ...props
}: Omit<PreviewProps, "name" | "mediaType" | "bytes"> & {
  read: FileRead | null;
  onRetry: () => void;
}) {
  const preview = useMemo(
    () =>
      read &&
      "bytes" in read &&
      previewOf(
        read.file.name,
        read.file.mediaType,
        read.bytes.subarray(0, 8192),
      ),
    [read],
  );
  if (read === null)
    return (
      <div className="grid flex-1 place-items-center">
        <Spinner />
      </div>
    );
  if ("error" in read)
    return read.error === "file.gone" ? (
      <StateMessage title={t("viewer.deleted")} />
    ) : (
      <StateMessage problem title={t("viewer.loadFailed")} text={t(read.error)}>
        <button type="button" className={secondaryButton} onClick={onRetry}>
          {t("viewer.tryAgain")}
        </button>
      </StateMessage>
    );
  if (!preview) return <NoPreview file={read.file} fallback={props.fallback} />;
  const View = previews[preview];
  return (
    <View
      {...props}
      name={read.file.name}
      mediaType={read.file.mediaType}
      bytes={read.bytes}
    />
  );
}

// As Slack's header: on the left the sharer's picture and name, then when and where it was shared
// and the file's name; on the right Download, Share file…, More and, after a divider, Close.
function Header({
  name,
  shared,
  where,
  ready,
  onDownload,
  onShare,
  onOpenWith,
  program,
  onShowInFolder,
}: {
  name: string;
  shared: Shared;
  where: string | null;
  ready: boolean;
  onDownload: () => void;
  /** Share file…, which opens its dialog over the viewer; absent in the preview. */
  onShare: ((from: HTMLElement) => void) | null;
  onOpenWith: () => void;
  /** A program, script or shortcut: no Open with your default app. */
  program: boolean;
  onShowInFolder: () => void;
}) {
  const when =
    shared.at !== null
      ? t("viewer.when", {
          day: dayLabel(shared.at, Date.now()),
          time: messageTime(shared.at).time,
        })
      : null;
  const place = [when, where].filter(Boolean).join(" ");
  return (
    <div className="flex h-15 flex-none items-center gap-3 border-line border-b ps-4 pe-3">
      <Avatar
        name={shared.sender.name}
        color={shared.sender.color}
        kind={shared.sender.kind}
      />
      <div className="grid min-w-0 flex-1">
        <p className="truncate font-bold text-body leading-snug">
          {memberName(shared.sender)}
        </p>
        <div className="flex min-w-0 items-baseline gap-1 text-fg-2 text-small">
          {place && <span className="flex-none">{place} –</span>}
          <Dialog.Title className="min-w-0 select-text truncate font-medium text-fg">
            {name}
          </Dialog.Title>
        </div>
      </div>
      <IconButton
        label={t("viewer.download")}
        side="bottom"
        aria-disabled={!ready}
        onClick={onDownload}
      >
        <DownloadIcon />
      </IconButton>
      {onShare && (
        <IconButton
          label={t("share.file")}
          side="bottom"
          onClick={(event) => onShare(event.currentTarget)}
        >
          <ForwardIcon />
        </IconButton>
      )}
      <Menu.Root>
        <Menu.Trigger asChild>
          <IconButton
            label={t("viewer.more")}
            side="bottom"
            className="data-[state=open]:bg-press data-[state=open]:text-fg"
          >
            <MoreIcon />
          </IconButton>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content
            align="end"
            sideOffset={4}
            className={`${menuContent} z-50`}
          >
            {!program && (
              <Menu.Item
                className={menuItem}
                disabled={!ready}
                onSelect={onOpenWith}
              >
                <OpenWithIcon />
                {t("viewer.openWith")}
              </Menu.Item>
            )}
            <Menu.Item
              className={menuItem}
              disabled={!ready}
              onSelect={onShowInFolder}
            >
              <FolderIcon />
              {t("viewer.showInFolder")}
            </Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
      <span className="mx-1 h-6 w-px flex-none bg-line" aria-hidden="true" />
      <Dialog.Close asChild>
        <IconButton label={t("viewer.close")} side="bottom">
          <CloseIcon />
        </IconButton>
      </Dialog.Close>
    </div>
  );
}

// A file without a preview: the same viewer, so every file opens in one place and a later
// preview fills the same frame, with its type icon, name and size, and the ways to open it
// elsewhere.
function NoPreview({
  file,
  fallback,
}: {
  file: { name: string; size: number; mediaType: string };
  fallback: ReactNode;
}) {
  return (
    <div className="grid h-full place-content-center justify-items-center p-8 text-center">
      <FileTypeIcon name={file.name} mediaType={file.mediaType} large />
      <p className="mt-5 max-w-md select-text font-semibold text-h2 [overflow-wrap:anywhere]">
        {file.name}
      </p>
      <p className="mt-0.5 text-fg-2 text-small">
        {kindOf(file.name)} · {formatSize(file.size)}
      </p>
      <p role="status" className="mt-4 text-fg-2">
        {t("viewer.noPreview")}
      </p>
      <div className="mt-5 flex flex-wrap justify-center gap-2">{fallback}</div>
    </div>
  );
}

function OpenWithIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="size-4 flex-none fill-none stroke-current stroke-[1.75] [stroke-linecap:round] [stroke-linejoin:round]"
    >
      <path d="M13 4h7v7" />
      <path d="M20 4l-9 9" />
      <path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />
    </svg>
  );
}
