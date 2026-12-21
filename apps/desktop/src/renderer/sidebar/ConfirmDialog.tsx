import * as Dialog from "@radix-ui/react-dialog";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import { useRowDialog } from "../chat/virtualRows.tsx";
import { ErrorIcon, Spinner } from "../icons.tsx";
import {
  dangerButton,
  dialogOverlay,
  primaryButton,
  secondaryButton,
} from "../look.ts";
import { type MessageKey, t } from "../messages.ts";

// Archive, Reset and Delete ask first, saying what each leaves behind, and so do Remove of a
// skill or a connection and unsaved edits before they go. A destructive action's button is in the
// danger style (Slack, Primer). While the host answers, the button shows the spinner and its verb
// and the dialog stays, so a refusal is always seen: when the host refuses, as while the agent is
// working, the dialog says why and stays open. Its first action, which takes focus, keeps things
// as they are. Above a dialog it was opened from, its scrim dims that one too.
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  cancel = "dialog.cancel",
  confirm,
  working,
  danger = false,
  onConfirm,
  returnFocus,
  afterConfirm,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  /** The action that keeps things as they are. */
  cancel?: MessageKey;
  confirm: MessageKey;
  /** The button's words while the host answers, such as Deleting…; the confirm's without. */
  working?: MessageKey;
  /** Deletes, resets, removes or discards. */
  danger?: boolean;
  /** Resolves null once it is done, or the catalogue key of why not. */
  onConfirm: () => Promise<MessageKey | null>;
  /** Where focus goes when the dialog closes without it. */
  returnFocus: RefObject<HTMLElement | null>;
  /**
   * Where focus goes once it is done, as the trigger may go with it: read as the dialog has closed,
   * also when what it acted on took the dialog with it, so it can be set as the action ends.
   */
  afterConfirm?: RefObject<HTMLElement | null>;
  /** What it acts on, one by one, under the description, such as Close all's cards. */
  children?: ReactNode;
}) {
  const keepRow = useRowDialog();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  // Whether the last confirm was done: focus then goes to `afterConfirm`. A ref, as the close's
  // focus is moved after the dialog may have unmounted with what it deleted.
  const confirmed = useRef(false);
  const content = useRef<HTMLDivElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setError(null);
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => busy || onOpenChange(next)}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={`${dialogOverlay} z-50`} />
        <Dialog.Content
          ref={content}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            keepRow(true);
            confirmed.current = false;
            cancelButton.current?.focus({ preventScroll: true });
          }}
          // Focus moves once the dialog has let go of it, as a move while it is open is taken
          // back into the dialog.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            (confirmed.current && afterConfirm
              ? afterConfirm
              : returnFocus
            ).current?.focus();
            keepRow(false);
          }}
          className="dialog-panel flex h-fit max-w-[420px] flex-col gap-4 p-5 [overflow-wrap:anywhere] max-[375px]:gap-2 max-[375px]:p-2 short:*:flex-none"
        >
          <div className="grid gap-1">
            <Dialog.Title className="title">{title}</Dialog.Title>
            <Dialog.Description className="text-fg-2 text-prose">
              {description}
            </Dialog.Description>
          </div>
          {children}
          {error && (
            <p
              role="alert"
              className="flex items-start gap-2 text-ui [&>svg]:mt-px"
            >
              <ErrorIcon />
              {t(error)}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Dialog.Close asChild>
              <button
                ref={cancelButton}
                type="button"
                aria-disabled={busy}
                className={secondaryButton}
              >
                {t(cancel)}
              </button>
            </Dialog.Close>
            <button
              type="button"
              aria-disabled={busy}
              onClick={async () => {
                if (busy) return;
                setBusy(true);
                const failed = await onConfirm();
                setBusy(false);
                setError(failed);
                if (failed === null) {
                  confirmed.current = true;
                  onOpenChange(false);
                  // What it acted on took the dialog with it before the host's answer, as a
                  // deleted row does: its close has moved focus nowhere.
                  if (content.current === null) afterConfirm?.current?.focus();
                }
              }}
              className={danger ? dangerButton : primaryButton}
            >
              {busy && <Spinner />}
              {t(busy && working ? working : confirm)}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
