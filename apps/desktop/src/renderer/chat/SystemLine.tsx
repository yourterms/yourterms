import type { ReactNode } from "react";
import { quietLine } from "../look.ts";
import { messageTime, Row } from "../Message.tsx";
import { t } from "../messages.ts";
import { Disclosure } from "./ToolCall.tsx";

// What happened outside a turn, as its own line in time, drawn as Slack draws a room event: the
// event's 14 px icon in the avatar gutter, then one grey line saying who did what with the clock
// time inline, no avatar, no name. It is no message: it marks nothing unread and takes no Activity
// row. As Slack's system messages, it takes the hover fill and a message's `toolbar` (`Row`), and
// shows the line of its `thread` under it. A background review's changes, a wake and a Compact
// each take one; events of one kind that come together are one line ("3 background tasks
// finished"). `onOpen` makes the words a button, which opens what they stand for: in place
// (`expanded`, with `details` under the line) or elsewhere, as the agent's Memory; `after` follows
// that button as words alone, such as a review's warning.
export function SystemLine({
  icon,
  at,
  children,
  onOpen,
  after,
  expanded,
  details,
  toolbar,
  thread,
}: {
  icon: ReactNode;
  /** When it happened, shown as the clock time; left out where that is not known. */
  at?: number;
  children: ReactNode;
  onOpen?: () => void;
  /** Words after the button, outside it. */
  after?: ReactNode;
  expanded?: boolean;
  details?: ReactNode;
  toolbar?: ReactNode;
  /** The line of the thread on it. */
  thread?: ReactNode;
}) {
  const time = at === undefined ? null : messageTime(at);
  return (
    <Row
      toolbar={toolbar}
      label={t("system.line")}
      className="grid grid-cols-[32px_minmax(0,1fr)] gap-x-2 px-(--column-pad) py-1"
    >
      <span className="flex h-6 items-center justify-center text-fg-3 [&_svg]:size-3.5">
        {icon}
      </span>
      <div className={`min-w-0 ${quietLine}`}>
        {onOpen ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onOpen}
            className="control -mx-1 flex min-w-0 items-center gap-1.5 rounded-md px-1 text-start hover:text-fg"
          >
            {children}
            {expanded !== undefined && <Disclosure open={expanded} />}
          </button>
        ) : (
          children
        )}
        {after}
        {time && (
          <time title={time.full} className="flex-none text-fg-3">
            {time.time}
          </time>
        )}
      </div>
      {details && <div className="col-start-2 mt-1">{details}</div>}
      {thread && <div className="col-start-2">{thread}</div>}
    </Row>
  );
}
