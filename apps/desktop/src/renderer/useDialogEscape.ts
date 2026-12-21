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
          !panel?.contains(event.target)
        )
          return;
        // A menu button’s data-state describes its menu. Follow the button’s
        // accessible description to the tooltip in its own portal.
        for (const trigger of panel.querySelectorAll("[aria-describedby]")) {
          if (
            trigger.ariaDescribedByElements?.some(
              (item) => item.role === "tooltip",
            )
          )
            return;
        }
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
