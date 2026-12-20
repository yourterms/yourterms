import * as Dialog from "@radix-ui/react-dialog";
import type { ClientParams } from "@yourterms/protocol";
import { type RefObject, useId, useRef, useState } from "react";
import { Avatar, ColorChoice, NameHint, nameCheck } from "../Avatar.tsx";
import { Instructions, revealField } from "../agent/tabParts.tsx";
import { IconButton } from "../IconButton.tsx";
import { CloseIcon, ErrorIcon } from "../icons.tsx";
import {
  dialogOverlay,
  primaryButton,
  secondaryButton,
  textField,
} from "../look.ts";
import { type MessageKey, t } from "../messages.ts";

export type AgentLooks = Required<
  Pick<ClientParams<"agent/create">, "name" | "color">
> &
  Pick<ClientParams<"agent/create">, "instructions">;

// New agent: a name and a colour, the next one chosen, as Grok Bot's Create dialog
// asks for a name and a colour, with the avatar above as it will look, the name's initials on it.
// Its model is the one the host picks for an agent named without one (the protocol's
// `agent/create`), changed afterwards in the agent's Settings. Create waits for
// the host, and the dialog stays open with the reason when it refuses.
export function AgentDialog({
  open,
  supportsInstructions,
  onOpenChange,
  color: firstColor,
  onSave,
  returnFocus,
  afterCreate,
}: {
  open: boolean;
  supportsInstructions: boolean;
  onOpenChange: (open: boolean) => void;
  /** The colour it starts on: the one after the newest agent's. */
  color: AgentLooks["color"];
  /** Resolves null once saved, or the catalogue key of why not. */
  onSave: (looks: AgentLooks) => Promise<MessageKey | null>;
  returnFocus: RefObject<HTMLElement | null>;
  /** Where focus goes once the agent is created: its chat's message box. */
  afterCreate: RefObject<HTMLElement | null>;
}) {
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [edited, setEdited] = useState(false);
  const created = useRef(false);
  const [color, setColor] = useState(firstColor);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  // Each opening starts empty, on the next colour.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setName("");
      setInstructions("");
      setEdited(false);
      created.current = false;
      setColor(firstColor);
      setError(null);
    }
  }
  const input = useRef<HTMLInputElement>(null);
  const trimmed = name.trim();
  const { valid, problem } = nameCheck(name, edited);
  const hint = useId();

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={`${dialogOverlay} z-40`} />
        <Dialog.Content
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            input.current?.select();
          }}
          // A click outside keeps typed text. Escape, Cancel and Close still close.
          onPointerDownOutside={(event) =>
            (trimmed !== "" || instructions !== "") && event.preventDefault()
          }
          // Created, the new agent's chat opens and its message box takes focus, as Slack opens a
          // new channel; otherwise focus goes back to the opener.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!created.current) return returnFocus.current?.focus();
            requestAnimationFrame(() => afterCreate.current?.focus());
          }}
          className="fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100vh-32px)] w-[min(460px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-line-strong bg-window pt-5 text-fg shadow-xl"
        >
          <Dialog.Title className="title ps-6 pe-14">
            {t("agent.newTitle")}
          </Dialog.Title>
          <Dialog.Description className="mt-1 px-6 text-fg-3 text-ui">
            {t("agent.dialogDescription")}
          </Dialog.Description>
          <form
            className="flex min-h-0 flex-col"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!valid || saving) return;
              setSaving(true);
              const failed = await onSave({
                name: trimmed,
                color,
                ...(instructions.trim() &&
                  supportsInstructions && { instructions }),
              });
              setSaving(false);
              setError(failed);
              if (failed !== null) return;
              created.current = true;
              onOpenChange(false);
            }}
          >
            <div
              inert={saving}
              className="grid min-h-0 gap-4 overflow-y-auto scroll-py-1 px-6 py-4"
            >
              <div className="flex justify-center">
                <Avatar name={trimmed} color={color} kind="agent" size="lg" />
              </div>
              <div className="grid gap-1">
                <label htmlFor={`${hint}-name`} className="font-medium">
                  {t("agent.name")}
                </label>
                <input
                  id={`${hint}-name`}
                  ref={input}
                  onFocus={revealField}
                  value={name}
                  aria-describedby={hint}
                  aria-invalid={problem !== null}
                  onChange={(event) => {
                    setName(event.target.value);
                    setEdited(true);
                  }}
                  className={textField}
                />
                <NameHint id={hint} problem={problem}>
                  {t("agent.nameDescription")}
                </NameHint>
              </div>
              <ColorChoice value={color} onChange={setColor} kind="agent" />
              {supportsInstructions && (
                <Instructions text={instructions} onChange={setInstructions} />
              )}
            </div>
            <div className="grid gap-3 border-line border-t px-6 py-4">
              {error && (
                <p role="alert" className="flex items-start gap-2 text-ui">
                  <ErrorIcon />
                  {t(error)}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Dialog.Close asChild>
                  <button type="button" className={secondaryButton}>
                    {t("dialog.cancel")}
                  </button>
                </Dialog.Close>
                <button
                  type="submit"
                  aria-disabled={!valid || saving}
                  className={primaryButton}
                >
                  {t("agent.create")}
                </button>
              </div>
            </div>
          </form>
          <Dialog.Close asChild>
            <IconButton
              label={t("dialog.close")}
              className="absolute end-4 top-4"
            >
              <CloseIcon />
            </IconButton>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
