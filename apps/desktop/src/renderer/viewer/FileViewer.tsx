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
  ExternalLinkIcon,
  FolderIcon,
  ForwardIcon,
  MoreIcon,
} from "../icons.tsx";
import { dialogOverlay, primaryButton, secondaryButton } from "../look.ts";
import { messageTime } from "../Message.tsx";
import { menuContent, menuItem, menuPadding } from "../menu.ts";
import { type MessageKey, t } from "../messages.ts";
import { memberName } from "../profile.ts";
import { useDialogEscape } from "../useDialogEscape.ts";
import { ImageView } from "./ImageView.tsx";
import { type Preview, previewOf } from "./kinds.ts";
import { PdfView } from "./PdfView.tsx";
import {
  type Keys,
  LoadingFile,
  type PreviewProps,
  StateMessage,
} from "./parts.tsx";
import { type Opened, type Shared, type ViewerRead, viewer } from "./store.ts";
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
      {opened && (
        <FileViewer key={opened.sent?.id ?? opened.name} opened={opened} />
      )}
    </Dialog.Root>
  );
}

function FileViewer({ opened }: { opened: Opened }) {
  const { read: readFile, shared, where, opener, sent } = opened;
  const [read, setRead] = useState<ViewerRead | null>(null);
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reads the file again on each Try again (`attempt`)
  useEffect(() => {
    let gone = false;
    setRead(null);
    void readFile().then((result) => {
      if (!gone) setRead(result);
    });
    return () => {
      gone = true;
    };
  }, [readFile, attempt]);
  // The host's record once read; until then the message's, which may hold only the name.
  const file = read && "file" in read ? read.file : null;
  const name = file?.name ?? opened.name;
  const truncated =
    read !== null && "truncated" in read && read.truncated === true;
  const bytes = read && "bytes" in read && !truncated ? read.bytes : null;

  // Opening a program, a script or a shortcut in the system's app would run it, so it is offered
  // Download and Show in folder only (the main process refuses it too).
  const program = opensAsProgram(name);

  const [notice, setNotice] = useState<MessageKey | null>(null);
  const keys: Keys = useRef(null);
  const onEscape: PreviewProps["onEscape"] = useRef(null);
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
  const content = useDialogEscape(() => {
    if (!onEscape.current?.()) close();
  });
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
  // Memory and skills open above the agent's details.
  const layer = sent ? "z-40" : "z-50";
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
        className={`${dialogOverlay} ${layer}`}
      />
      <Dialog.Content
        ref={content}
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          // The preview takes focus once it shows (`useFocusOnShow`); until then the dialog holds it.
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (sent) focusBack(opener, sent.id);
          else opener?.focus();
        }}
        onPointerDownOutside={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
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
        className={`fixed inset-x-12 top-10 bottom-7 ${layer} mx-auto flex max-w-[1280px] flex-col overflow-hidden rounded-xl border border-line-strong bg-card text-fg shadow-xl outline-none max-[900px]:inset-x-0 max-[900px]:bottom-0 max-[900px]:rounded-none max-[900px]:border-0`}
      >
        <Header
          name={name}
          shared={shared}
          where={where}
          ready={bytes !== null}
          truncated={truncated}
          program={program}
          onDownload={download}
          onShare={share && sent ? (from) => share(sent, from) : null}
          onOpenWith={openWith}
          onShowInFolder={showInFolder}
        />
        {truncated && (
          <p
            role="status"
            className="border-line border-b bg-sunk px-4 py-2 text-fg-2 text-ui"
          >
            {t("viewer.partial")}
          </p>
        )}
        {notice && (
          <p
            role="alert"
            className="flex flex-none items-center gap-2 border-line border-b bg-error-bg px-4 py-2 text-ui"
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
  read: ViewerRead | null;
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
  if (read === null) return <LoadingFile />;
  if ("empty" in read) return <StateMessage title={t(read.empty)} />;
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
  truncated,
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
  truncated: boolean;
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
    <div className="flex h-12 flex-none items-center gap-2 border-line border-b ps-4 pe-3 max-[300px]:gap-1 max-[300px]:px-1 max-[300px]:[&>:first-child]:hidden">
      <Avatar
        name={shared.sender.name}
        color={shared.sender.color}
        kind={shared.sender.kind}
      />
      <div className="grid min-w-0 flex-1">
        <p className="truncate font-semibold">{memberName(shared.sender)}</p>
        <div className="flex min-w-0 items-baseline gap-1 text-fg-2 text-small">
          {place && (
            <>
              <span
                className="truncate tabular-nums max-[300px]:hidden"
                title={place}
              >
                {place}
              </span>
              <span className="max-[300px]:hidden">–</span>
            </>
          )}
          <Dialog.Title
            className="min-w-[30%] select-text truncate font-medium text-fg"
            title={name}
          >
            {name}
          </Dialog.Title>
        </div>
      </div>
      {!truncated && (
        <>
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
                collisionPadding={menuPadding}
                className={menuContent}
              >
                {!program && (
                  <Menu.Item
                    className={menuItem}
                    disabled={!ready}
                    onSelect={onOpenWith}
                  >
                    <ExternalLinkIcon />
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
          <span
            className="mx-1 h-6 w-px flex-none bg-line max-[300px]:hidden"
            aria-hidden="true"
          />
        </>
      )}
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
    <div className="grid h-full place-content-center-safe justify-items-center overflow-y-auto bg-card p-6 text-center">
      <FileTypeIcon name={file.name} mediaType={file.mediaType} large />
      <p className="title mt-4 max-w-md select-text [overflow-wrap:anywhere]">
        {file.name}
      </p>
      <p className="mt-1 text-fg-2 text-small tabular-nums">
        {kindOf(file.name)} · {formatSize(file.size)}
      </p>
      <p role="status" className="mt-4 text-fg-2 text-prose">
        {t("viewer.noPreview")}
      </p>
      <div className="mt-4 flex flex-wrap justify-center gap-2">{fallback}</div>
    </div>
  );
}
