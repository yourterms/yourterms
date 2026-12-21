// The app moves focus when the thing that held it disappears, in the same update that removes it,
// and never because the host's answer arrived: an action's dialog, row or pane can go on the
// host's event well before its answer, and focus moved at the answer would take it from wherever
// the member, the keyboard or a screen reader has put it since.
import {
  type FocusEvent,
  type MouseEvent,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
} from "react";

/**
 * Props for an element that, as it leaves the window while it holds focus, gives focus to what
 * `to` returns once that update is done. It receives the new element if the ref was reattached.
 *
 * It holds focus while focus last landed in it, or in a menu or dialog it opened (React's focus
 * events reach it from portals), and has gone nowhere else since: focus on nothing, or on a dialog
 * around it that took it as something inside went, is nowhere. A menu that closed before its row
 * went, returning focus to its opener on a timer, so leaves the row holding focus. React detaches
 * the ref while the element is still in the document.
 */
export function useHandOnFocus(
  to: (replacement: HTMLElement | null) => HTMLElement | null | undefined,
): {
  ref: (node: HTMLElement | null) => void;
  onFocus: (event: FocusEvent) => void;
  onBlur: (event: FocusEvent) => void;
} {
  const target = useRef(to);
  useLayoutEffect(() => {
    target.current = to;
  });
  const element = useRef<HTMLElement | null>(null);
  // The element focus last landed on inside, in a portal too; null once it went elsewhere.
  const held = useRef<EventTarget | null>(null);
  const ref = useCallback((node: HTMLElement | null) => {
    const from = element.current;
    element.current = node;
    const last = held.current;
    if (node !== null || from === null || last === null) return;
    // A replacement may later leave without ever receiving focus itself.
    held.current = null;
    const active = document.activeElement;
    const nowhere =
      active === null || active === document.body || active.contains(from);
    if (nowhere || active === last || from.contains(active))
      // Once the element is gone: moved while it is still there, focus would be taken back by a
      // dialog's focus trap that goes with it.
      queueMicrotask(() => target.current(element.current)?.focus());
  }, []);
  const onFocus = useCallback((event: FocusEvent) => {
    held.current = event.target;
  }, []);
  // To another element: the next focus event marks it again if it is inside. To nothing, focus
  // went nowhere.
  const onBlur = useCallback((event: FocusEvent) => {
    if (event.relatedTarget !== null) held.current = null;
  }, []);
  return { ref, onFocus, onBlur };
}

// Key Show more by its page cursor or row limit. The outgoing button gives focus
// to the first new row. Live updates can add rows above the last one while we wait,
// so remember that row on activation. Null means the list was empty.
export function useShowMoreFocus(
  list: RefObject<HTMLElement | null>,
  empty?: RefObject<HTMLElement | null>,
) {
  const last = useRef<Element | null | undefined>(undefined);
  const handOn = useHandOnFocus((replacement) => {
    const rows = list.current;
    const previous = last.current;
    last.current = undefined;
    if (!rows || previous === undefined) return replacement ?? empty?.current;
    if (previous && previous.parentElement !== rows) return replacement ?? rows;
    const first = previous
      ? previous.nextElementSibling
      : rows.firstElementChild;
    // A whole page can be hidden, for example when every skill lacks a valid header.
    return (first && pageTarget(first)) ?? replacement ?? rows;
  });
  return {
    ...handOn,
    onClickCapture(event: MouseEvent<HTMLButtonElement>) {
      if (event.currentTarget.ariaDisabled !== "true")
        last.current = list.current?.lastElementChild ?? null;
    },
  };
}

// A group heading can come before the page's first entry.
function pageTarget(first: Element) {
  let row: Element | null = first;
  while (row instanceof HTMLElement) {
    if (row.hasAttribute("tabindex")) return row;
    // A switch with aria-disabled can still receive focus while the host is busy.
    const button = row.querySelector<HTMLButtonElement>("button:enabled");
    if (button) return button;
    row = row.nextElementSibling;
  }
}

/** Keep the focused paging button visible together with its status. */
export function keepFocusedInView(element: HTMLElement | null) {
  if (element?.contains(document.activeElement))
    element.scrollIntoView({ block: "nearest" });
}
