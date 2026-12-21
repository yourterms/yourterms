import { useId, useState } from "react";
import { Logo } from "./icons.tsx";
import { primaryButton, secondaryButton } from "./look.ts";
import { t } from "./messages.ts";

// The agents view's first screen when the app has no host address: one field for `<host>:<port>`,
// which the main process checks, saves and connects to.
export function HostAddress({
  onSave,
}: {
  /** Resolves false, changing nothing, when the text is not an address. */
  onSave: (text: string) => Promise<boolean>;
}) {
  return (
    <main className="grid h-full place-items-center overflow-y-auto p-6">
      <div className="grid w-[min(420px,100%)] gap-4">
        <Logo className="size-10" />
        <div className="grid gap-1">
          <h1 className="title">{t("hostAddress.title")}</h1>
          <p className="text-fg-2 text-prose">{t("hostAddress.description")}</p>
        </div>
        <AddressForm address={null} onSave={onSave} onCancel={null} />
      </div>
    </main>
  );
}

// The address field with Connect, and Cancel when there is an address to keep: on the first
// screen, and in Settings › Agent host, where Change address opens it in place.
export function AddressForm({
  address,
  onSave,
  onCancel,
}: {
  /** The address in use, which the field starts from; null when there is none. */
  address: string | null;
  /** Resolves false, changing nothing, when the text is not an address. */
  onSave: (text: string) => Promise<boolean>;
  /** Leaves the address as it is; null while there is none to keep. */
  onCancel: (() => void) | null;
}) {
  const [text, setText] = useState(address ?? "");
  const [invalid, setInvalid] = useState(false);
  const [saving, setSaving] = useState(false);
  const error = useId();

  return (
    <form
      className="grid gap-4"
      onSubmit={async (event) => {
        event.preventDefault();
        if (saving || text.trim() === "") return;
        setSaving(true);
        const saved = await onSave(text.trim());
        setSaving(false);
        setInvalid(!saved);
      }}
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: the field is all this form asks for, opened on purpose
        autoFocus
        aria-label={t("hostAddress.field")}
        aria-invalid={invalid}
        aria-describedby={invalid ? error : undefined}
        placeholder={t("hostAddress.example")}
        value={text}
        onChange={(event) => setText(event.target.value)}
        className="h-8 min-w-0 rounded-lg border border-line-strong bg-window px-3 placeholder:text-fg-3 aria-invalid:border-error-edge"
      />
      {invalid && (
        <p id={error} role="alert" className="text-error-fg text-ui">
          {t("hostAddress.invalid")}
        </p>
      )}
      <div className="flex justify-end gap-2">
        {onCancel && (
          <button type="button" onClick={onCancel} className={secondaryButton}>
            {t("hostAddress.cancel")}
          </button>
        )}
        <button
          type="submit"
          aria-disabled={text.trim() === "" || saving}
          className={primaryButton}
        >
          {t("hostAddress.connect")}
        </button>
      </div>
    </form>
  );
}
