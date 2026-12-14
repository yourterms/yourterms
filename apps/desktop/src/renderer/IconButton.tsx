import * as Tooltip from "@radix-ui/react-tooltip";
import type { ComponentProps, ReactNode } from "react";
import { tabFocusOnly } from "./tooltip.ts";

// A button that shows only an icon: its label is its accessible name and appears as a tooltip
// on hover and keyboard focus, on the `side` that keeps it off the text around the button. A
// `quiet` one is an action in the transcript, as in Codex: a lighter, smaller glyph
// (line-contrast keeps 3:1). A `toolbar` one is a button of a message's floating toolbar, as
// Slack's: 32 px with an 18 px glyph, its tooltip after 60 ms. A `shortcut` (such as "T" or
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
            className={`control grid flex-none place-items-center hover:bg-hover hover:text-fg ${toolbar ? "size-8 rounded-lg [&>svg]:size-[18px]" : "size-7 rounded-md"} ${quiet ? "text-line-contrast focus-visible:text-fg [&>svg]:size-3.5 [&>svg]:stroke-[1.5]" : "text-fg-2"} ${className}`}
            {...props}
          >
            {children}
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            side={side}
            sideOffset={4}
            className="z-50 flex items-baseline gap-2 rounded-md bg-fg px-2 py-1 text-small text-window data-[state=closed]:animate-fade-out data-[state=delayed-open]:animate-fade-in"
          >
            {label}
            {shortcut && <kbd className="font-sans opacity-70">{shortcut}</kbd>}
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
