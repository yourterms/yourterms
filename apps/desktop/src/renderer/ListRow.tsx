import type { ReactNode } from "react";

/**
 * A sidebar row's fill: the hover and press fills, or selected with a darker fill pointed at and
 * held down.
 */
export function rowFill(selected: boolean): string {
  return selected
    ? "bg-selected hover:bg-selected-hover active:bg-selected-press"
    : "hover:bg-hover active:bg-press";
}

/**
 * A list row's frame, for the element that holds a `ListRow` (a button, an option): padded 6 × 8
 * px, rounded, with the row's fill (`rowFill`).
 */
export function listRowFrame(selected: boolean): string {
  return `relative w-full rounded-md px-2 py-1.5 text-start ${rowFill(selected)}`;
}

// One row of a list of people or agents, drawn the same for both, as Slack's sidebar row: the
// avatar at the leading edge, 10 px from two lines, or the two lines alone (a thread's row). The
// first holds the name, its marks after it (the primary star or pin, and an agent's live marks, as
// Slack's status emoji and huddle headphones) and, at the trailing end, the time or a control. The
// second, small and quieter, holds the preview, which is cut at its end, and at its trailing end
// the count badge, as Slack's mention badge. Unread, as Slack's: the name bold and the preview in
// full ink, no dot. A row that shows a message (an Activity row, a search result) has its text
// under the two lines, on up to two lines, the avatar at the top; its second line, then only where
// it says something.
export function ListRow({
  avatar,
  name,
  nameClass = "",
  marks,
  trailing,
  preview,
  badge,
  unread,
  text,
  outcome,
}: {
  avatar?: ReactNode;
  name: string;
  /** Such as a quieter colour for a hidden agent. */
  nameClass?: string;
  /** After the name, such as the pin and the primary star. */
  marks?: ReactNode;
  /** At the first line's trailing end: the time, or a control. */
  trailing?: ReactNode;
  preview: string;
  /** At the second line's trailing end: how many things wait for the member (`CountBadge`). */
  badge?: ReactNode;
  unread: boolean;
  /** The message, under the two lines. */
  text?: ReactNode;
  /** Under the message, never cut with it: such as how a card was settled. */
  outcome?: ReactNode;
}) {
  return (
    <span
      className={`grid ${avatar === undefined ? "" : "grid-cols-[auto_minmax(0,1fr)]"} gap-2.5 ${text === undefined ? "items-center" : "items-start"}`}
    >
      {avatar}
      <span className="grid min-w-0">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={`min-w-0 truncate ${unread ? "font-bold" : "font-medium"} ${nameClass}`}
          >
            {name}
          </span>
          {marks}
          {trailing !== undefined && (
            <span className="ms-auto flex-none ps-1 text-fg-3 text-small">
              {trailing}
            </span>
          )}
        </span>
        {(text === undefined || preview !== "") && (
          <span
            className={`flex min-w-0 items-center gap-1.5 text-small ${unread ? "text-fg" : "text-fg-2"}`}
          >
            <span className="min-w-0 flex-1 truncate">{preview}</span>
            {badge}
          </span>
        )}
        {text !== undefined && (
          <span className="line-clamp-2 text-ui">{text}</span>
        )}
        {outcome}
      </span>
    </span>
  );
}

/**
 * How many things wait for the member, as Slack's mention badge: the count in the window's ground
 * on an ink pill, 16 px tall.
 */
export function CountBadge({ count }: { count: number }) {
  return (
    <span className="h-4 min-w-4 flex-none rounded-full bg-fg px-1 text-center font-bold text-initials text-window leading-4">
      {count}
    </span>
  );
}
