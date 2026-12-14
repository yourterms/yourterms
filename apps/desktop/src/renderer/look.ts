// Looks shared across the window's folders: an app error, the dialogs' scrim and buttons and
// the transcript's quiet lines.

/** An app error, as in the brand sample: a crimson edge on a pale crimson ground, with the
 * error mark and its word. */
export const errorBox =
  "flex w-full select-text items-start gap-2.5 rounded-md border-error-edge border-s-[3px] bg-error-bg py-2 ps-3 pe-3 text-fg text-ui leading-normal [&>svg]:mt-0.5";

/**
 * A modal's scrim, fading in and out with it, under its z-index: `z-40`, or `z-50` above another
 * dialog.
 */
export const dialogOverlay =
  "fixed inset-0 bg-scrim data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in";

/** A dialog's secondary action, such as Cancel. */
export const secondaryButton =
  "control inline-flex h-8 flex-none items-center gap-1.5 rounded-md border border-line-strong px-3 font-medium hover:bg-hover aria-disabled:text-fg-3 aria-disabled:hover:bg-transparent";

/** A dialog's primary action, such as Save. */
export const primaryButton =
  "control-primary inline-flex h-8 flex-none items-center gap-1.5 rounded-md bg-accent px-3 font-medium text-on-accent hover:bg-accent-hover aria-disabled:opacity-40 aria-disabled:hover:bg-accent";

/**
 * A destructive action, such as Delete, Reset, Remove and Discard: the primary button in the app
 * error's crimson with white text, as Slack's `danger` style and Primer's danger button.
 */
export const dangerButton =
  "control-primary inline-flex h-8 flex-none items-center gap-1.5 rounded-md bg-crimson px-3 font-medium text-[#fff] hover:opacity-90 aria-disabled:opacity-40 aria-disabled:hover:opacity-40";

/**
 * The transcript's one secondary style, as Slack's context text and Codex's dim line: small grey
 * text in regular weight with one 14 px icon, for every line that is not a message's text (a run of
 * work, the status row, a wake marker, a card's line, Seen).
 */
export const quietLine =
  "flex min-h-6 items-center gap-1.5 text-fg-2 text-small [&_img]:size-3.5 [&_svg]:size-3.5 [&_svg]:flex-none";

/** A quiet line that opens on click: a run of work or one of its items. */
export const workLine = `control max-w-full rounded-md px-1 -mx-1 text-start hover:text-fg aria-expanded:text-fg ${quietLine}`;
