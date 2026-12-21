import * as Dialog from "@radix-ui/react-dialog";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import { useRowDialog } from "../chat/virtualRows.tsx";
import { useHandOnFocus } from "../focus.ts";
import { ErrorIcon, Spinner } from "../icons.tsx";
import {
  dangerButton,
  dialogOverlay,
  primaryButton,
  secondaryButton,
} from "../look.ts";
import { type MessageKey, t } from "../messages.ts";
import { useDialogEscape } from "../useDialogEscape.ts";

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
   * Where focus goes once it is confirmed, as the trigger may go with it, read as the dialog goes:
   * when the host answers, or before, when what it acted on takes the dialog with it.
   */
  afterConfirm?: () => HTMLElement | null | undefined;
  /** What it acts on, one by one, under the description, such as Close all's cards. */
  children?: ReactNode;
}) {
  const keepRow = useRowDialog();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  // Whether the dialog was confirmed since it opened: focus then goes to `afterConfirm`. A ref, as
  // it is read as the dialog goes, also with what it acted on.
  const confirmed = useRef(false);
  const cancelButton = useRef<HTMLButtonElement>(null);
  // Focus inside the dialog moves on as the dialog goes (`focus.ts`), never on the host's answer.
  const { ref, ...focus } = useHandOnFocus(() =>
    confirmed.current && afterConfirm ? afterConfirm() : returnFocus.current,
  );
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setError(null);
  }

  const change = (next: boolean) => busy || onOpenChange(next);
  const panel = useDialogEscape(change, ref);
  return (
    <Dialog.Root open={open} onOpenChange={change}>
      <Dialog.Portal>
        <Dialog.Overlay className={`${dialogOverlay} z-50`} />
        <Dialog.Content
          ref={panel}
          {...focus}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            keepRow(true);
            confirmed.current = false;
            cancelButton.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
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
                confirmed.current = true;
                const failed = await onConfirm();
                setBusy(false);
                setError(failed);
                if (failed === null) onOpenChange(false);
                else confirmed.current = false;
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
