import * as Tooltip from "@radix-ui/react-tooltip";
import type { ComponentProps, ReactNode } from "react";
import { tabFocusOnly } from "./tooltip.ts";

// A button that shows only an icon: its label is its accessible name and appears as a tooltip
// on hover and keyboard focus, on the `side` that keeps it off the text around the button. A
// `quiet` one is a lighter glyph in the transcript. A message's floating `toolbar` shows
// its tooltips after 60 ms, as Slack's does. A `shortcut` (such as "T" or
// "Ctrl+C") follows the label in the tooltip, as every action shows its key, and is the
// key a message's row presses it with (`Row` in Message.tsx).
export function IconButton({
  label,
  quiet = false,
  toolbar = false,
  shortcut,
  side = "top",
  children,
  className = "",
  ...props
}: {
  label: string;
  quiet?: boolean;
  toolbar?: boolean;
  shortcut?: string;
  side?: "top" | "right" | "bottom" | "left";
  children: ReactNode;
} & ComponentProps<"button">) {
  return (
    <Tooltip.Provider delayDuration={toolbar ? 60 : 500}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild onFocus={tabFocusOnly}>
          <button
            type="button"
            aria-label={label}
            aria-keyshortcuts={shortcut && ariaKeys(shortcut)}
            data-key={shortcut}
            className={`control grid size-8 flex-none place-items-center rounded-lg hover:bg-hover hover:text-fg ${quiet ? "text-fg-3 focus-visible:text-fg" : "text-fg-2"} ${className}`}
            {...props}
          >
            {children}
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            side={side}
            sideOffset={4}
            className="z-50 flex items-baseline gap-2 rounded-lg bg-fg px-3 py-1 font-medium text-ui text-window animate-fade-in"
          >
            {label}
            {shortcut && (
              <kbd className="font-sans font-normal text-small opacity-70">
                {shortcut}
              </kbd>
            )}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

/** A shortcut as `aria-keyshortcuts` writes it: "Ctrl+C" as "Control+C", "⌘C" as "Meta+C". */
export function ariaKeys(shortcut: string): string {
  return shortcut.replace("Ctrl+", "Control+").replace("⌘", "Meta+");
}
