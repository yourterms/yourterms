// The menu standard's numbers (the rules are in the README's "Look and text"): every menu in the
// window takes its look from these classes, so a new menu gets the standard by using them. A card
// 192 to 320 px wide that fades in over 140 ms and out over 120 ms; items 32 px high with 14 px
// text and a 16 px icon, the pale highlight at once for pointer and keyboard alike; a destructive
// item in the error ink, tinted pale crimson when highlighted; an item that waits dimmed in place,
// its reason in a 12 px line under it.
export const menuContent =
  "z-50 min-w-48 max-w-80 rounded-lg border border-line bg-card p-1 text-fg shadow-lg data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in";

/** A select's menu: at least as wide as its button. */
export const selectContent = `${menuContent} min-w-(--radix-dropdown-menu-trigger-width)`;

const item =
  "flex h-8 items-center gap-2 whitespace-nowrap rounded-md px-2 text-body outline-none data-[highlighted]:bg-surface-2 data-[disabled]:text-fg-3 aria-disabled:text-fg-3 [&>svg]:flex-none data-[disabled]:[&>svg]:text-fg-3 aria-disabled:[&>svg]:text-fg-3";

export const menuItem = `${item} [&>svg]:text-fg-2`;

/**
 * A destructive item, one that cannot be undone (delete, reset, remove): last in its menu, after a
 * separator, in the error ink with its icon, and pale crimson under the highlight: the pale fill
 * warns at the moment of choice and fits the app's other pale fills, where a solid crimson row
 * would be the loudest thing in the app.
 */
export const dangerItem = `${item} text-error-fg [&>svg]:text-error-fg data-[highlighted]:[&:not([aria-disabled=true])]:bg-error-bg`;

export const menuSeparator = "my-1 h-px bg-line";

/** Why items wait: under the first item it explains, or at the top when it covers the whole menu. */
export const menuReason = "max-w-72 px-2 pb-1.5 text-fg-2 text-small";
