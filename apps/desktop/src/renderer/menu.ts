/** Keep 8 px clear of each edge and the top bar, which takes native clicks. */
export const menuPadding = { top: 48, right: 8, bottom: 8, left: 8 };

// Radix measures the space left on the side where the menu opens. At high zoom a
// menu can outgrow even the larger side, so let its items scroll inside that space.
const panel =
  "z-50 max-h-(--radix-popper-available-height) max-w-[min(320px,var(--radix-popper-available-width))] overflow-auto rounded-xl border border-line-strong bg-card p-1 text-fg shadow-lg data-[state=open]:animate-fade-in";

export const menuContent = `${panel} min-w-[min(192px,var(--radix-popper-available-width))]`;

/** A select's menu: at least as wide as its button. */
export const selectContent = `${panel} min-w-(--radix-dropdown-menu-trigger-width)`;

const item =
  "flex min-h-8 items-center gap-2 whitespace-nowrap rounded-row px-3 text-body data-[highlighted]:bg-hover data-[disabled]:text-fg-3 aria-disabled:text-fg-3 max-[300px]:whitespace-normal [&>svg]:flex-none data-[disabled]:[&>svg]:text-fg-3 aria-disabled:[&>svg]:text-fg-3";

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
export const menuReason = "max-w-72 px-3 pb-2 text-fg-2 text-small";
