// Forward message… and Share file…, Slack's two actions: a forward sends a message to an
// agent's chat as a card quoting it, frozen as it was (who, what, files, when and where), after the
// member's optional note; a share sends one file to an agent's chat as a message with that file
// attached, as attaching it there does. One destination each, an agent's chat, never a thread;
// the dialog is Slack's: the destination field, the note, what goes, and Forward or Share.
import * as Dialog from "@radix-ui/react-dialog";
import type { Agent, ForwardedMessage, MessageRef } from "@yourterms/protocol";
import {
  createContext,
  type KeyboardEvent,
  useContext,
  useRef,
  useState,
} from "react";
import { Avatar } from "../Avatar.tsx";
import { IconButton } from "../IconButton.tsx";
import { CloseIcon, ErrorIcon, Spinner } from "../icons.tsx";
import { dialogOverlay, primaryButton } from "../look.ts";
import { messageTime, useMemberSender } from "../Message.tsx";
import { type MessageKey, t } from "../messages.ts";
import { memberName } from "../profile.ts";
import type { SentFile, Shared } from "../viewer/store.ts";
import { type FileRead, SentFiles } from "./Files.tsx";
import { dayLabel } from "./grouping.ts";
import { Markdown } from "./Markdown.tsx";
import { RecipientField } from "./ToField.tsx";

/**
 * A message as its toolbar or menu offers it to Forward message…: its item, and what the card will
 * show of it apart from who showed how and where it is, which its conversation adds; a forward
 * offers its note with the quote it holds nested (the runner's `forwardOf`). `opener` is where
 * focus goes back to when its menu, which opened the dialog, is gone.
 */
export type ForwardFrom = {
  itemId: string;
  message: Pick<
    ForwardedMessage,
    "sender" | "turnId" | "text" | "at" | "forwarded"
  >;
  files: SentFile[];
  opener: HTMLElement | null;
};

/** What the dialog sends: a message, with the card it will show, or a file. */
export type Forwarding =
  | {
      kind: "message";
      ref: MessageRef;
      card: ForwardedMessage;
      files: SentFile[];
    }
  | { kind: "file"; file: SentFile };

/** An agent the dialog sends to, its chat the destination. */
export type Destination = Pick<Agent, "id" | "name" | "color" | "chatId">;

/**
 * A forwarded card's View message: opens its original, resolving null, or the catalogue key of why
 * it cannot, as when the message or its conversation is gone. Only the agents view has it.
 */
export const ViewOriginal = createContext<
  ((card: ForwardedMessage) => Promise<MessageKey | null>) | null
>(null);

// A forwarded message as Slack's card: a rule at its leading edge, the sender's picture and
// name as they showed when it was forwarded, the text as it was sent (an agent's as Markdown), the
// message it forwarded in turn as a card inside it, the files in the innermost card, as a message
// shows them, and a line saying where and when, with View message, which says so in its place once
// the original is confirmed gone, and says why beside it when it could not tell, keeping it to try
// again. A file opened from it shows in the viewer as the forward's (`shared`), the message holding
// the card. In the dialog's preview (`preview`) it is the same card without View message.
export function ForwardedCard({
  card,
  files,
  shared,
  onReadFile,
  preview = false,
}: {
  card: Omit<ForwardedMessage, "forwarded"> & {
    forwarded?: Omit<ForwardedMessage, "forwarded">;
  };
  files: SentFile[];
  /** Who sent the forward and when, for the viewer's header of a file opened from it. */
  shared: Shared;
  onReadFile: (fileId: string) => Promise<FileRead>;
  preview?: boolean;
}) {
  const viewOriginal = useContext(ViewOriginal);
  // Why View message did not open the original: confirmed gone (`forward.unavailable`), which takes
  // the button's place, or a failure that may pass, such as the host being away, said beside it.
  const [failed, setFailed] = useState<MessageKey | null>(null);
  const name = memberName(card.author);
  const kind = card.sender === "member" ? "person" : "agent";
  const view = preview ? null : viewOriginal;
  const when = t("viewer.when", {
    day: dayLabel(card.at, Date.now()),
    time: messageTime(card.at).time,
  });
  const own = card.forwarded === undefined ? files : [];
  return (
    <figure
      aria-label={t("forward.card", { name })}
      className="grid min-w-0 gap-1 justify-self-stretch border-line-strong border-s-4 ps-3"
    >
      <figcaption className="flex min-w-0 items-center gap-1.5">
        <Avatar
          name={card.author.name}
          color={card.author.color}
          kind={kind}
          size="xs"
        />
        <span className="truncate font-bold text-ui">{name}</span>
      </figcaption>
      {card.text !== "" &&
        (card.sender === "agent" ? (
          <div className="min-w-0 select-text">
            <Markdown text={card.text} />
          </div>
        ) : (
          <p className="select-text whitespace-pre-wrap text-body [overflow-wrap:anywhere]">
            {card.text}
          </p>
        ))}
      {card.forwarded && (
        <ForwardedCard
          card={card.forwarded}
          files={files}
          shared={shared}
          onReadFile={onReadFile}
          preview={preview}
        />
      )}
      {own.length > 0 && (
        <SentFiles files={own} shared={shared} onRead={onReadFile} />
      )}
      {/* Each part after the first carries its separator, the same space on each side of it, so a
          line never ends in one. */}
      <p className="flex flex-wrap items-baseline gap-x-1.5 text-fg-2 text-small">
        <span>
          {t(card.inThread ? "forward.inThread" : "forward.inChat", {
            name: card.agent.name,
          })}
        </span>
        <span className="whitespace-nowrap">
          <Separator />
          <time title={messageTime(card.at).full}>{when}</time>
        </span>
        {view && failed !== "forward.unavailable" && (
          <span className="whitespace-nowrap">
            <Separator />
            <button
              type="button"
              onClick={async () => setFailed(await view(card))}
              className="control rounded-sm font-medium text-fg underline-offset-2 hover:underline"
            >
              {t("forward.view")}
            </button>
          </span>
        )}
        {view && failed && (
          <span>
            <Separator />
            <span role="status">{t(failed)}</span>
          </span>
        )}
      </p>
    </figure>
  );
}

/** The "·" between the parts of a card's footer, as wide on its right as the gap on its left. */
function Separator() {
  return (
    <span aria-hidden="true" className="me-1.5">
      ·
    </span>
  );
}

// The dialog, mounted once in the window and open while `target` is set, as Slack's "Forward this
// message" and "Share this file": a title with Close, the recipient field New message has
// (`RecipientField`), then one box holding the note and, under it, what goes (the card, or the
// file), and the primary button. Focus starts in the recipient field; choosing an agent moves it to
// the note, where Enter sends and Shift+Enter starts a new line. While a name typed there is not
// chosen, nothing is sent, so a send never goes to the chip shown before. While the host answers,
// the button says Forwarding… or Sharing… and nothing closes the dialog; a refusal says why and
// keeps it open. Escape clears what was typed, then closes the dialog, and focus goes back to what
// opened it.
export function ForwardDialog({
  target,
  destinations,
  onSend,
  onClose,
  onFocusBack,
  onReadFile,
}: {
  target: Forwarding | null;
  /** The agents it can go to, in the list's order: every one not archived. */
  destinations: Destination[];
  /** Sends to the agent; resolves null once the host accepted it, or the catalogue key of why not. */
  onSend: (to: Destination, note: string) => Promise<MessageKey | null>;
  onClose: () => void;
  /** Moves focus as it closes: back to what opened it, or once sent to where it went. */
  onFocusBack: () => void;
  /** Reads a file of what goes, for its preview's thumbnails. */
  onReadFile: (fileId: string) => Promise<FileRead>;
}) {
  return (
    <Dialog.Root open={target !== null}>
      {target && (
        <ForwardContent
          target={target}
          destinations={destinations}
          onSend={onSend}
          onClose={onClose}
          onFocusBack={onFocusBack}
          onReadFile={onReadFile}
        />
      )}
    </Dialog.Root>
  );
}

function ForwardContent({
  target,
  destinations,
  onSend,
  onClose,
  onFocusBack,
  onReadFile,
}: {
  target: Forwarding;
  destinations: Destination[];
  onSend: (to: Destination, note: string) => Promise<MessageKey | null>;
  onClose: () => void;
  onFocusBack: () => void;
  onReadFile: (fileId: string) => Promise<FileRead>;
}) {
  const member = useMemberSender();
  const [to, setTo] = useState<Destination | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const noteBox = useRef<HTMLTextAreaElement>(null);
  const message = target.kind === "message";
  const close = () => busy || onClose();

  async function send() {
    if (busy) return;
    if (to === null || choosing) {
      setError(to === null ? "forward.chooseFirst" : "newMessage.choosing");
      picker.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    const failed = await onSend(to, note.trim());
    setBusy(false);
    setError(failed);
  }

  return (
    <Dialog.Portal>
      <Dialog.Overlay className={`${dialogOverlay} z-50`} />
      <Dialog.Content
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          picker.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onFocusBack();
        }}
        onEscapeKeyDown={(event) => {
          // A typed name is cleared first, as the field's Escape does.
          event.preventDefault();
          if (!choosing || document.activeElement !== picker.current) close();
        }}
        onPointerDownOutside={(event) => {
          event.preventDefault();
          close();
        }}
        className="fixed top-1/2 left-1/2 z-50 grid max-h-[calc(100vh-48px)] w-[min(560px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-4 rounded-xl border border-line bg-card p-5 text-fg shadow-xl data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in"
      >
        <div className="flex items-center gap-3">
          <Dialog.Title className="min-w-0 flex-1 truncate font-semibold text-h1">
            {t(message ? "forward.title" : "forward.shareTitle")}
          </Dialog.Title>
          <IconButton
            label={t("forward.close")}
            aria-disabled={busy}
            onClick={close}
          >
            <CloseIcon />
          </IconButton>
        </div>
        <RecipientField
          inputRef={picker}
          agents={destinations}
          selected={to}
          choosing={choosing}
          onChoosing={setChoosing}
          onChoose={(agentId) => {
            setTo(destinations.find(({ id }) => id === agentId) ?? null);
            setError(null);
            noteBox.current?.focus();
          }}
          onRemove={() => setTo(null)}
          disabled={busy}
          className="rounded-lg border border-line-strong px-3 focus-within:border-fg-3"
        />
        <div className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] rounded-lg border border-line-strong focus-within:border-fg-3">
          <textarea
            ref={noteBox}
            aria-label={t("forward.noteLabel")}
            placeholder={t("forward.note")}
            value={note}
            // What goes is fixed while the host answers.
            readOnly={busy}
            rows={2}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
              if (
                event.key !== "Enter" ||
                event.shiftKey ||
                event.nativeEvent.isComposing
              )
                return;
              event.preventDefault();
              void send();
            }}
            className="field-sizing-content max-h-40 min-h-14 resize-none bg-transparent px-3 pt-2.5 pb-1 text-body outline-none placeholder:text-fg-3"
          />
          {/* What goes, as the chat will show it; inert, so Tab passes its links and buttons by. */}
          <section
            aria-label={t("forward.preview")}
            inert
            className="min-h-0 overflow-y-auto px-3 pt-1 pb-3"
          >
            {target.kind === "message" ? (
              <ForwardedCard
                card={target.card}
                files={target.files}
                shared={{ sender: member, at: null }}
                onReadFile={onReadFile}
                preview
              />
            ) : (
              <SentFiles
                files={[target.file]}
                shared={{ sender: member, at: null }}
                onRead={onReadFile}
              />
            )}
          </section>
        </div>
        <div className="flex items-center justify-end gap-3">
          {error && (
            <p
              role="alert"
              className="flex min-w-0 flex-1 items-start gap-2 text-ui"
            >
              <ErrorIcon />
              {t(error)}
            </p>
          )}
          <button
            type="button"
            aria-disabled={busy || to === null || choosing}
            onClick={() => void send()}
            className={primaryButton}
          >
            {busy && <Spinner />}
            {t(
              message
                ? busy
                  ? "forward.sending"
                  : "forward.send"
                : busy
                  ? "forward.sharing"
                  : "forward.share",
            )}
          </button>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  );
}
