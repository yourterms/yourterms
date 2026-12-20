import type { ReactNode } from "react";

/** Selection stays visible while pointing at the open row. */
export function rowFill(selected: boolean): string {
  return selected ? "bg-selected" : "hover:bg-hover active:bg-press";
}

/** Two lines in the agent list, including in the shorter layout. */
export function listRowFrame(selected: boolean): string {
  return `relative h-12 w-full rounded-row px-2 text-start focus-visible:-outline-offset-2 [@media(max-height:745px)]:h-11 ${rowFill(selected)} ${selected ? "font-medium" : ""}`;
}

// One row of a list of people or agents, drawn the same for both, as Slack's sidebar row: the
// avatar at the leading edge, 8 px from two lines, or the two lines alone (a thread's row). The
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
  preview: ReactNode;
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
      className={`grid ${avatar === undefined ? "" : "grid-cols-[auto_minmax(0,1fr)]"} gap-2 ${text === undefined ? "items-center" : "items-start"}`}
    >
      {avatar}
      <span className="grid min-w-0">
        <span className="flex min-w-0 items-center gap-2">
          <span
            className={`min-w-0 truncate text-body ${unread || text !== undefined ? "font-semibold" : ""} ${nameClass}`}
          >
            {name}
          </span>
          {marks}
          {trailing !== undefined && (
            <span className="ms-auto flex-none ps-1 font-normal text-fg-3 text-small tabular-nums [[aria-current]_&]:text-fg-2">
              {trailing}
            </span>
          )}
        </span>
        {(text === undefined || preview !== "") && (
          <span
            className={`flex min-h-4.5 min-w-0 items-center gap-2 font-normal text-small tabular-nums ${unread ? "text-fg" : "text-fg-2"}`}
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

/** Requests use rust, plain unread counts use the text colour. */
export function CountBadge({
  count,
  waiting = true,
}: {
  count: number | string;
  waiting?: boolean;
}) {
  return (
    <span
      className={`inline-block h-4.5 min-w-4.5 flex-none rounded-full px-1 text-center font-semibold text-small tabular-nums ${waiting ? "bg-waiting text-window" : "bg-surface-2 text-fg"}`}
    >
      {count}
    </span>
  );
}
