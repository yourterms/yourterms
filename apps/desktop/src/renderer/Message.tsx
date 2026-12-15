import type { AgentColor } from "@yourterms/protocol";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useMemo,
} from "react";
import { Avatar, type AvatarKind } from "./Avatar.tsx";
import { ContextMenuOn } from "./MenuParts.tsx";
import { t } from "./messages.ts";
import { memberName, useProfile } from "./profile.ts";

/** Who sent a message: the member, a person or an agent, drawn by the same avatar. */
export type Sender = { name: string; color: AgentColor; kind: AvatarKind };

/**
 * For a message's control that can reach its trailing edge (a posted result's line, a thread's
 * line, a task's row): it stops short of the floating toolbar's width, so no toolbar covers it.
 */
export const clearOfToolbar = "max-w-[calc(100%-6.5rem)]";

/**
 * The member as a sender, with Settings › Profile's name and colour: "You" by the person icon
 * until the profile names them.
 */
export function useMemberSender(): Sender {
  const { name, color } = useProfile();
  return useMemo(() => ({ name, color, kind: "person" }), [name, color]);
}

/**
 * A message's time beside its sender's name: the time of day in the member's locale, hours
 * unpadded; the same without AM or PM for a grouped message's gutter; and the full date and time
 * for its tooltip.
 */
export function messageTime(
  at: number,
  locale?: string,
): { time: string; short: string; full: string } {
  // The formats show UTC, and the moment is moved by the system's offset at that moment, read
  // now, so a change of the system's time zone shows at once although the formats are kept.
  const date = new Date(at - new Date(at).getTimezoneOffset() * 60_000);
  const { hours, full } = formatsOf(locale);
  return {
    time: hours.format(date),
    // In a grouped message's gutter, as Slack's: without AM or PM, so it fits the 32 px.
    short: hours
      .formatToParts(date)
      .filter(({ type }) => type !== "dayPeriod")
      .map(({ value }) => value)
      .join("")
      .trim(),
    full: full.format(date),
  };
}

/**
 * The formats `messageTime` uses, made once per locale, because making one costs far more than
 * using it. Without a locale they are the default
 * locale's, made again when the window's language changes.
 */
const formats = new Map<
  string,
  { hours: Intl.DateTimeFormat; full: Intl.DateTimeFormat }
>();

function formatsOf(locale: string | undefined) {
  const key = locale ?? `default ${navigator.language}`;
  let made = formats.get(key);
  if (!made) {
    made = {
      hours: new Intl.DateTimeFormat(locale, {
        hour: "numeric",
        minute: "2-digit",
        timeZone: "UTC",
      }),
      full: new Intl.DateTimeFormat(locale, {
        dateStyle: "full",
        timeStyle: "short",
        timeZone: "UTC",
      }),
    };
    formats.set(key, made);
  }
  return made;
}

/**
 * Whether a press may start selecting text in the transcript: the main mouse button, on its own
 * content but not on a control, such as a toolbar's button. A press in a menu or dialog a toolbar
 * opened is none either: they render outside the transcript, though their events bubble through
 * it, and hiding the toolbars would take away the menu's anchor while the press is down.
 */
export function startsSelection({
  pointerType,
  button,
  target,
  currentTarget,
}: {
  pointerType: string;
  button: number;
  target: EventTarget;
  currentTarget: Pick<Element, "contains">;
}): boolean {
  if (pointerType !== "mouse" || button !== 0) return false;
  const element = target as Element;
  return (
    currentTarget.contains(element) &&
    element.closest("button, a, input, textarea") === null
  );
}

/**
 * The keys of a message's toolbar actions, pressed while focus is in its row: Slack's T, F and
 * Ctrl+C (⌘C), and M where Slack has no key, since every action shows its key.
 */
export const actionKeys = {
  reply: "T",
  forward: "F",
  copy: t("message.copyShortcut"),
  more: "M",
} as const;

/** The shortcut a key press makes, as a toolbar button's `shortcut` writes it: "T", "Ctrl+C", "⌘C". */
export function shortcutOf({
  key,
  ctrlKey,
  metaKey,
  altKey,
  shiftKey,
}: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">):
  | string
  | null {
  if (altKey || shiftKey || key.length !== 1) return null;
  return `${ctrlKey ? "Ctrl+" : ""}${metaKey ? "⌘" : ""}${key.toUpperCase()}`;
}

/**
 * Lets a link or a control under the toolbar take the pointer, such as a code block's Copy code
 * under the bar pinned at the top of a tall message: while the pointer is over one of the bar's
 * buttons and one lies beneath it, in this row or the one the bar reaches over, the buttons pass
 * the pointer through (`data-yield`), so it stays clickable; anywhere else, or once the pointer
 * leaves the row, they take it again. The bar's padding never takes it.
 */
function yieldToControls(event: ReactPointerEvent<HTMLDivElement>) {
  const bar = event.currentTarget.querySelector<HTMLElement>("[data-toolbar]");
  if (bar === null) return;
  const { clientX: x, clientY: y } = event;
  const overButton =
    event.type !== "pointerleave" &&
    [...bar.querySelectorAll("button")].some((button) => {
      const box = button.getBoundingClientRect();
      return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
    });
  const link = overButton
    ? document
        .elementsFromPoint(x, y)
        .find(
          (element) =>
            !bar.contains(element) &&
            element.closest("a[href], button") !== null,
        )
    : undefined;
  bar.toggleAttribute("data-yield", link !== undefined);
  // The pointer is then on that control's row, as `:hover` would have it.
  if (link && pointerMoved(event)) hover(link.closest("[data-row]"));
}

/** A mouse or pen moved: content moving under a pointer at rest says nothing about it. */
function pointerMoved(event: ReactPointerEvent): boolean {
  if (event.pointerType === "touch") return false;
  return (
    event.type !== "pointermove" ||
    event.movementX !== 0 ||
    event.movementY !== 0
  );
}

/**
 * Marks the message row under the pointer (`data-hover`, which shows its fill and toolbar) as the
 * pointer moves in the transcript, `event.currentTarget`. Content that moves under a pointer at
 * rest, as a reply streaming in or the view scrolled by the wheel, keeps the row it was on, as
 * Slack's does; CSS's `:hover` would pass to whatever slides under the pointer.
 */
export function pointRow(event: ReactPointerEvent<HTMLElement>) {
  if (!pointerMoved(event)) return;
  const target = event.target as Element;
  // A bar that lets a link or a control beneath take the pointer has given it to that row (`yieldToControls`).
  if (target.closest("[data-yield]")) return;
  hover(event.type === "pointerleave" ? null : target.closest("[data-row]"));
}

/**
 * No message is pointed at until the pointer next moves: after the app itself moved the view, as
 * a send or Jump to newest message does, the row that was under the pointer has gone from under it.
 */
export function clearHover() {
  hover(null);
}

/** Marks `row` as the one pointed at, and no other: there is one pointer. */
function hover(row: Element | null) {
  const was = document.querySelector("[data-row][data-hover]");
  if (was === row) return;
  was?.removeAttribute("data-hover");
  row?.setAttribute("data-hover", "");
}

// A row of the transcript that acts as a message: the hover fill while pointed at (`pointRow`), holding
// keyboard focus or while its toolbar's menu is open, and its `toolbar` floating at the row's
// trailing edge across the row's top edge, as Slack's (its toolbar is at
// `top: -16px; right: 17px`, and `top: -28px` for a message grouped under the one before, whose
// text starts at the row's top; 32 px buttons in a group with 4 px padding and a 12 px radius).
// Over a headed row the bar ends where the text starts. The bar shows at once, takes no room and
// blocks no drag that selects text (`data-selecting` on the transcript while a mouse button is
// held down); only its buttons take the pointer, and not over a link or a control (`yieldToControls`); rows'
// controls that can reach the trailing edge keep its width clear (`clearOfToolbar`). The row is
// itself a stop for Tab, a group named as a message, so the keys reach it before its buttons:
// while focus is on the row or one of its toolbar's buttons, a toolbar action's key presses that
// action (`actionKeys`), never a key a link, a menu or a dialog the toolbar opened handles, Ctrl+C
// only while no text is selected; a menu's key opens the menu.
export function Row({
  toolbar,
  grouped = false,
  label,
  className,
  children,
  onKeyDown: onTriggerKeyDown,
  ...trigger
}: {
  toolbar?: ReactNode;
  /** Grouped under the message before: its text starts at the row's top. */
  grouped?: boolean;
  /** What the row is, for screen readers, such as "Message from Assistant". */
  label: string;
  /** The row's grid: its columns and padding. */
  className: string;
  children: ReactNode;
} & Omit<ComponentProps<"div">, "className" | "children">) {
  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const row = event.currentTarget;
    const target = event.target;
    // Only the row itself and its toolbar's buttons: a link in the message keeps its keys, and a
    // menu or dialog the toolbar opened, which renders outside the row, its own.
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      !(target instanceof Element) ||
      (target !== row && !row.querySelector("[data-toolbar]")?.contains(target))
    )
      return;
    const shortcut = shortcutOf(event);
    if (
      shortcut === null ||
      !(Object.values(actionKeys) as string[]).includes(shortcut) ||
      (shortcut === actionKeys.copy && !window.getSelection()?.isCollapsed)
    )
      return;
    const button = row.querySelector<HTMLButtonElement>(
      `[data-toolbar] [data-key="${shortcut}"]`,
    );
    if (button === null) return;
    event.preventDefault();
    if (button.getAttribute("aria-haspopup") === null) {
      button.click();
      return;
    }
    // A menu's trigger opens on its own keys, not on a click.
    button.focus();
    button.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: a message row, not a set of form fields
    <div
      // Props of the right-click menu's trigger (`ContextMenuOn`), when it wraps the row.
      {...trigger}
      data-row=""
      role="group"
      aria-label={label}
      tabIndex={toolbar ? 0 : undefined}
      onKeyDown={(event) => {
        onTriggerKeyDown?.(event);
        if (toolbar) onKeyDown(event);
      }}
      onPointerMove={toolbar ? yieldToControls : undefined}
      onPointerLeave={toolbar ? yieldToControls : undefined}
      className="group/message -outline-offset-2 has-focus-visible:bg-hover has-[[data-toolbar]_[aria-expanded=true]]:bg-hover focus-visible:bg-hover data-hover:bg-hover"
    >
      <div className={`relative ${className}`}>
        {children}
        {toolbar && (
          // The bar's track runs from its place above the row to the row's end, so on a tall
          // message scrolled past its top the bar stays at the top of what shows of it, as Slack's.
          <div
            className={`pointer-events-none absolute end-[17px] bottom-0 ${grouped ? "-top-7" : "-top-4"} z-10`}
          >
            {/* biome-ignore lint/a11y/useSemanticElements: a message's actions, not a set of form fields */}
            <div
              data-toolbar
              role="group"
              aria-label={t("message.actions")}
              className="sticky top-1 flex rounded-xl border border-line bg-card p-1 opacity-0 shadow-toolbar group-focus-visible/message:[&_button]:pointer-events-auto group-has-focus-visible/message:[&_button]:pointer-events-auto group-has-[[data-toolbar]_[aria-expanded=true]]/message:[&_button]:pointer-events-auto group-data-hover/message:[&_button]:pointer-events-auto data-yield:[&_button]:pointer-events-none! group-focus-visible/message:opacity-100 group-has-focus-visible/message:opacity-100 group-has-[[data-toolbar]_[aria-expanded=true]]/message:opacity-100 group-data-hover/message:opacity-100 in-data-selecting:hidden"
            >
              {toolbar}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// A message with its sender, one layout for the member, people and agents, as Slack lays out
// every message: a 32 px gutter with the sender's avatar, then the name in bold and the time on the
// first line and the content under it, so all text shares one edge. A chat is one-to-one, so an
// agent's name carries no Agent label here: the chat's heading says it once; where senders
// mix, as in search results and Activity, the label stays. A message `grouped` under the sender's
// last one, within 5 minutes, has no avatar, name or time: its gutter shows the time while the row
// is pointed at or focused. Only the content differs between senders. The row spans the pane from
// the sidebar, as Slack's (`--column-pad` at each side, no column), with its toolbar (`Row`). A
// name left empty is the member before Settings › Profile names them: "You" by the person icon.
// The row (`data-row`) is what a jump to the message washes on arrival (`highlightOnArrival`). A
// message with a `menu` opens it on right-click or Shift+F10, the items of its More actions; a
// right-click on selected text keeps the window's own menu with Copy.
export function Message({
  sender,
  at,
  grouped = false,
  toolbar,
  menu,
  mark,
  children,
}: {
  sender: Sender;
  /** When it was sent; left out where that is not known. */
  at?: number;
  grouped?: boolean;
  /** Beside the sender's name, what the message is besides theirs, such as a routine's run. */
  mark?: ReactNode;
  /** The floating toolbar's buttons. */
  toolbar?: ReactNode;
  /** The items of its More actions, for its right-click menu. */
  menu?: ReactNode;
  children: ReactNode;
}) {
  const time = at === undefined ? null : messageTime(at);
  const name = memberName(sender);
  const row = (
    <Row
      toolbar={toolbar}
      grouped={grouped}
      label={t("message.from", { name })}
      className={`grid grid-cols-[32px_minmax(0,1fr)] gap-x-2 px-(--column-pad) ${grouped ? "pt-0.5 pb-1.5" : "py-1.5"}`}
    >
      {grouped ? (
        <time
          title={time?.full}
          className="invisible pt-0.5 text-end text-fg-3 text-small group-has-focus-visible/message:visible group-data-hover/message:visible"
        >
          {time?.short}
        </time>
      ) : (
        <Avatar name={sender.name} color={sender.color} kind={sender.kind} />
      )}
      <div className="min-w-0">
        <div className={grouped ? "sr-only" : "flex items-baseline gap-2"}>
          <h2 className="truncate font-bold text-body">{name}</h2>
          {mark}
          {time && !grouped && (
            <time title={time.full} className="flex-none text-fg-3 text-small">
              {time.time}
            </time>
          )}
        </div>
        {children}
      </div>
    </Row>
  );
  return menu ? <ContextMenuOn items={menu}>{row}</ContextMenuOn> : row;
}
