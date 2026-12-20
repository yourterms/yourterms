// Shared by context menus and dropdowns. Commands highlight immediately on pointer and
// keyboard navigation. A disabled command keeps the reason just below its label.
export const menuContent =
  "z-50 min-w-48 max-w-80 rounded-xl border border-line-strong bg-card p-1 text-fg shadow-lg data-[state=open]:animate-fade-in";

/** A select's menu: at least as wide as its button. */
export const selectContent = `${menuContent} min-w-(--radix-dropdown-menu-trigger-width)`;

const item =
  "flex h-8 items-center gap-2 whitespace-nowrap rounded-row px-3 text-body data-[highlighted]:bg-hover data-[disabled]:text-fg-3 aria-disabled:text-fg-3 [&>svg]:flex-none data-[disabled]:[&>svg]:text-fg-3 aria-disabled:[&>svg]:text-fg-3";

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
