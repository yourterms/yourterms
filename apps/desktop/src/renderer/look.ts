// Looks shared across the window's folders.

/** The app's crimson error mark, edge and word. */
export const errorBox =
  "flex w-full select-text items-start gap-2 rounded-xl border border-error-edge bg-error-bg px-3 py-2 text-fg text-ui [&>svg]:mt-px";

/** A modal's scrim under its z-index (z-40, or z-50 above another dialog). */
export const dialogOverlay = "fixed inset-0 bg-scrim";

const field = "rounded-lg border border-line-strong bg-window text-body";

export const textField = `${field} h-8 min-w-0 px-3 placeholder:text-fg-3 aria-invalid:border-error-edge`;

/** The model picker needs room for a second line when it shows the provider. */
export const selectTrigger = `${field} control flex min-h-8 items-center gap-2 px-3 py-1 hover:bg-hover data-[state=open]:bg-hover [&>svg]:text-fg-2`;

/** Search in a popup, with an inset ring around the query and its icon. */
export const searchField = `${field} h-8 w-full ps-9 pe-3 placeholder:text-fg-3 focus:focus-ring focus:-outline-offset-2`;

const button =
  "inline-flex h-8 flex-none items-center justify-center gap-2 rounded-lg px-3 font-semibold text-ui";

/** A dialog's secondary action, such as Cancel. */
export const secondaryButton = `${button} control border border-line-strong hover:bg-hover aria-disabled:text-fg-3 aria-disabled:hover:bg-transparent`;

/** A dialog's primary action, such as Save. */
export const primaryButton = `${button} control-primary bg-accent text-on-accent hover:bg-accent-hover aria-disabled:opacity-40 aria-disabled:hover:bg-accent`;

/** A destructive action, such as Delete, Reset, Remove and Discard. */
export const dangerButton = `${button} control-primary bg-crimson text-on-crimson hover:opacity-90 aria-disabled:opacity-40 aria-disabled:hover:opacity-40`;

/** The transcript's secondary lines, such as a run of work, a status or a wake marker. */
export const quietLine =
  "flex min-h-6 items-center gap-2 text-fg-2 text-small [&_img]:size-3 [&_svg]:size-4 [&_svg]:flex-none";

/** A quiet line that opens on click: a run of work or one of its items. */
export const workLine = `control max-w-full rounded-row px-1 -mx-1 text-start hover:text-fg aria-expanded:text-fg ${quietLine}`;
