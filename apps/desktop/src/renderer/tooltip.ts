import type { FocusEvent } from "react";

// Whether Tab is moving focus now: set as Tab goes down and cleared once that key's task is done,
// so it holds for the focus Tab moves itself, which happens in the same task, and never for focus
// moved later, such as what a closing menu, popover or dialog gives back, even when Tab was pressed
// while it closed. Unit tests import it in Node, without a document.
let tabbing = false;
if (typeof document !== "undefined")
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Tab") return;
      tabbing = true;
      setTimeout(() => (tabbing = false));
    },
    true,
  );

// A tooltip trigger's `onFocus`. Radix opens a tooltip on any focus but a pointer press's, so also
// on the focus a closing menu, popover or dialog gives back to its trigger, after a click or a key
// alike, which left a "Context" tooltip over the ring after Compact chat; it opens here on focus
// that Tab moves only, and on hover, as Slack's and VS Code's do.
export function tabFocusOnly(event: FocusEvent<HTMLElement>): void {
  if (!tabbing) event.preventDefault();
}
