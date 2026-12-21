// The app moves focus when the thing that held it disappears, in the same update that removes it,
// and never because the host's answer arrived: an action's dialog, row or pane can go on the
// host's event well before its answer, and focus moved at the answer would take it from wherever
// the member, the keyboard or a screen reader has put it since.
import { type FocusEvent, useCallback, useLayoutEffect, useRef } from "react";

/**
 * Props for an element that, as it leaves the window while it holds focus, gives focus to what
 * `to` returns once that update is done, so a destination the update adds counts.
 *
 * It holds focus while focus last landed in it, or in a menu or dialog it opened (React's focus
 * events reach it from portals), and has gone nowhere else since: focus on nothing, or on a dialog
 * around it that took it as something inside went, is nowhere. A menu that closed before its row
 * went, returning focus to its opener on a timer, so leaves the row holding focus. React detaches
 * the ref while the element is still in the document.
 */
export function useHandOnFocus(to: () => HTMLElement | null | undefined): {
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
    if (node !== null || from === null || held.current === null) return;
    const active = document.activeElement;
    const nowhere =
      active === null || active === document.body || active.contains(from);
    if (nowhere || active === held.current || from.contains(active))
      // Once the element is gone: moved while it is still there, focus would be taken back by a
      // dialog's focus trap that goes with it.
      queueMicrotask(() => target.current()?.focus());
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
