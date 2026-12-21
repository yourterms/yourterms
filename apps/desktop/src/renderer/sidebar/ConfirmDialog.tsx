import * as Dialog from "@radix-ui/react-dialog";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import { watchMemberFocus } from "../focus.ts";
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
   * also when what it acted on took the dialog with it, so it can be set as the action ends. Focus
   * goes there only if the member has not moved it themselves since confirming (`focus.ts`).
   */
  afterConfirm?: RefObject<HTMLElement | null>;
  /** What it acts on, one by one, under the description, such as Close all's cards. */
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  // Once the last confirm was done, whether the member has moved focus since: focus then goes to
  // `afterConfirm` unless they have; null while not done. A ref, as the close's focus is moved
  // after the dialog may have unmounted with what it deleted.
  const confirmed = useRef<(() => boolean) | null>(null);
  const content = useRef<HTMLDivElement>(null);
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
          onOpenAutoFocus={() => {
            confirmed.current = null;
          }}
          // Focus moves once the dialog has let go of it, as a move while it is open is taken
          // back into the dialog.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const moved = confirmed.current;
            if (moved === null) returnFocus.current?.focus();
            else if (!moved()) (afterConfirm ?? returnFocus).current?.focus();
          }}
          className="fixed top-1/2 left-1/2 z-50 grid w-[min(420px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl border border-line bg-card p-5 text-fg shadow-xl data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in"
        >
          <div className="grid gap-1">
            <Dialog.Title className="font-semibold text-h1">
              {title}
            </Dialog.Title>
            <Dialog.Description className="text-fg-2">
              {description}
            </Dialog.Description>
          </div>
          {children}
          {error && (
            <p role="alert" className="flex items-start gap-2 text-ui">
              <ErrorIcon />
              {t(error)}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Dialog.Close asChild>
              <button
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
                const moved = watchMemberFocus();
                const failed = await onConfirm();
                setBusy(false);
                setError(failed);
                if (failed === null) {
                  confirmed.current = moved;
                  onOpenChange(false);
                  // What it acted on took the dialog with it before the host's answer, as a
                  // deleted row does: its close has moved focus nowhere.
                  if (content.current === null && !moved())
                    afterConfirm?.current?.focus();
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
