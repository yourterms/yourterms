import { useCallback } from "react";
import { useStable } from "./useStable.ts";

/**
 * Radix can focus a dialog before its document listener stops sending Escape to
 * the dialog underneath. Take the key at the window, only inside this panel.
 * Leave Escape in a picker or another dialog in its own portal alone.
 */
export function useDialogEscape(
  onOpenChange: (open: boolean) => void,
  attach?: (node: HTMLDivElement | null) => void,
) {
  const change = useStable(onOpenChange);
  return useCallback(
    (panel: HTMLDivElement | null) => {
      if (!panel) return;
      attach?.(panel);
      function onKeyDown(event: KeyboardEvent) {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          event.isComposing ||
          event.keyCode === 229 ||
          !(event.target instanceof Node) ||
          !panel?.contains(event.target) ||
          // A tooltip stays in its own portal while focus remains in this panel.
          // Leave Escape to Radix while a trigger here shows a tooltip.
          panel.querySelector(
            '[data-state="delayed-open"], [data-state="instant-open"]',
          )
        )
          return;
        event.preventDefault();
        change(false);
      }
      window.addEventListener("keydown", onKeyDown, true);
      return () => {
        window.removeEventListener("keydown", onKeyDown, true);
        attach?.(null);
      };
    },
    [attach, change],
  );
}
