import * as Tooltip from "@radix-ui/react-tooltip";
import type { Reaction } from "@yourterms/protocol";
import { useState } from "react";
import { t } from "../messages.ts";
import { tabFocusOnly } from "../tooltip.ts";

const names = new Intl.ListFormat("en", { type: "conjunction" });

// The reactions under a message, as Slack's: a pale pill
// per emoji, in the order each was first added, with how many reacted with it, and who on hover or
// when Tab reaches it. A pill is a button, as Slack's, so the keyboard reaches who reacted; only the
// agent reacts so far, so a click only shows or hides who reacted: once people react, it
// toggles the member's own, which is highlighted, as in Slack.
export function Reactions({
  reactions = [],
  nameOf,
}: {
  reactions?: Reaction[];
  /** Who reacted, as the pill's tooltip names them. */
  nameOf: (reaction: Reaction) => string;
}) {
  const byEmoji = Map.groupBy(reactions, ({ emoji }) => emoji);
  if (byEmoji.size === 0) return null;
  return (
    <div className="flex flex-wrap gap-2 pt-1">
      {[...byEmoji].map(([emoji, each]) => {
        const label = t("chat.reacted", {
          names: names.format(each.map(nameOf)),
          emoji,
        });
        return (
          <Pill key={emoji} emoji={emoji} count={each.length} label={label} />
        );
      })}
    </div>
  );
}

// A reaction's pill. Enter or Space on it shows or hides who reacted, as a click does, so
// activating it never just takes the tooltip away from a keyboard user.
function Pill({
  emoji,
  count,
  label,
}: {
  emoji: string;
  count: number;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip.Provider delayDuration={300}>
      <Tooltip.Root open={open} onOpenChange={setOpen}>
        <Tooltip.Trigger
          asChild
          onFocus={tabFocusOnly}
          onClick={(event) => {
            // Radix closes the tooltip on a click; a click toggles it instead.
            event.preventDefault();
            setOpen((shown) => !shown);
          }}
        >
          <button
            type="button"
            aria-label={label}
            className="control flex h-8 items-center gap-1 rounded-full border border-line-strong bg-sunk px-2 font-semibold text-fg-2 text-small tabular-nums hover:bg-hover"
          >
            <span aria-hidden className="text-[16px] leading-none">
              {emoji}
            </span>
            <span aria-hidden>{count}</span>
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            side="top"
            sideOffset={4}
            className="z-50 animate-fade-in rounded-lg bg-fg px-3 py-1 font-medium text-ui text-window"
          >
            {label}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}
