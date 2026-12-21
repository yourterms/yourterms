// The app moves focus when the thing that held it disappears, in the same update that removes it,
// and never because the host's answer arrived: an action's dialog, row or pane can go on the
// host's event well before its answer, and focus moved at the answer would take it from wherever
// the member, the keyboard or a screen reader has put it since.
import { type FocusEvent, useCallback, useLayoutEffect, useRef } from "react";

/**
 * Props for an element that, as it leaves the window with focus inside it, gives focus to what
 * `to` returns once that update is done, so a destination the update adds counts. Inside counts
 * what it opened too, a menu or a dialog in a portal, as React's focus events reach the element
 * from them; React detaches the ref while the element and its focus are still in the document.
 */
export function useHandOnFocus(to: () => HTMLElement | null | undefined): {
  ref: (node: HTMLElement | null) => void;
  onFocus: (event: FocusEvent) => void;
} {
  const target = useRef(to);
  useLayoutEffect(() => {
    target.current = to;
  });
  const element = useRef<HTMLElement | null>(null);
  // The last element inside that took focus, in a portal too.
  const focused = useRef<EventTarget | null>(null);
  const ref = useCallback((node: HTMLElement | null) => {
    const active = document.activeElement;
    if (
      node === null &&
      active !== null &&
      (element.current?.contains(active) || focused.current === active)
    )
      // Once the element is gone: moved while it is still there, focus would be taken back by a
      // dialog's focus trap that goes with it.
      queueMicrotask(() => target.current()?.focus());
    element.current = node;
  }, []);
  const onFocus = useCallback((event: FocusEvent) => {
    focused.current = event.target;
  }, []);
  return { ref, onFocus };
}
