// One menu per object, as desktop apps such as VS Code and Slack open an object's own menu on
// right-click: an object's ⋯ menu and the menu right-click or Shift+F10 opens on it hold the same
// items in the same order, written once with these parts, which take Radix's dropdown or
// context-menu primitives from the menu they are drawn in.
import * as ContextMenu from "@radix-ui/react-context-menu";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  createContext,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useContext,
} from "react";
import {
  dangerItem,
  menuContent,
  menuItem,
  menuPadding,
  menuReason,
  menuSeparator,
} from "./menu.ts";

const Parts = createContext<typeof DropdownMenu | typeof ContextMenu>(
  DropdownMenu,
);

/**
 * A command. One that `waits` stays in place, dimmed, and reachable by keyboard and screen readers,
 * which read it as unavailable with its reason (`reason`, the ID of a `MenuReason`); choosing it does
 * nothing and leaves the menu open.
 */
export function MenuItem({
  danger = false,
  waits = false,
  reason,
  onSelect,
  children,
}: {
  /** Cannot be undone: last, in the error ink. */
  danger?: boolean;
  waits?: boolean;
  reason?: string;
  onSelect: () => void;
  children: ReactNode;
}) {
  const { Item } = useContext(Parts);
  return (
    <Item
      className={danger ? dangerItem : menuItem}
      aria-disabled={waits || undefined}
      aria-describedby={waits ? reason : undefined}
      onSelect={(event) => (waits ? event.preventDefault() : onSelect())}
    >
      {children}
    </Item>
  );
}

export function MenuSeparator() {
  const { Separator } = useContext(Parts);
  return <Separator className={menuSeparator} />;
}

/** Why items wait, as a line under the first it explains, or at the top for the whole menu. */
export function MenuReason({
  id,
  children,
}: {
  id: string;
  children: ReactNode;
}) {
  return (
    <p id={id} className={menuReason}>
      {children}
    </p>
  );
}

/** The object's ⋯ (or ⋮) menu on `trigger`, its end aligned with the button, 4 px below it. */
export function DropdownOn({
  trigger,
  items,
}: {
  trigger: ReactNode;
  items: ReactNode;
}) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          collisionPadding={menuPadding}
          className={menuContent}
        >
          {items}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/**
 * Right-click and Shift+F10 on `children`, the object, open `items` at the pointer, the same items
 * as its ⋯ menu. A right-click on text the member selected keeps the window's own menu, with Copy,
 * whatever was selected or clicked before; the keys always open the object's.
 */
export function ContextMenuOn({
  items,
  children,
}: {
  items: ReactNode;
  children: ReactNode;
}) {
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger
        asChild
        onKeyDown={fromKeyboard}
        onContextMenuCapture={keepTextMenu}
      >
        {children}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content
          collisionPadding={menuPadding}
          className={menuContent}
        >
          <Parts.Provider value={ContextMenu}>{items}</Parts.Provider>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

/**
 * A right-click (a real one, not the keys') on selected text goes on to the window's text menu: it
 * stops before the object's menu takes it, and nothing prevents the window's.
 */
function keepTextMenu(event: MouseEvent<HTMLElement>) {
  if (event.nativeEvent.isTrusted && onSelection(event.clientX, event.clientY))
    event.stopPropagation();
}

/** Whether the point is on the window's selected text, now. */
function onSelection(x: number, y: number): boolean {
  const selection = getSelection();
  if (selection === null || selection.isCollapsed) return false;
  for (let i = 0; i < selection.rangeCount; i++)
    for (const box of selection.getRangeAt(i).getClientRects())
      if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom)
        return true;
  return false;
}

/**
 * Shift+F10 or the Menu key, which the window does not get as a right-click on every system: one
 * at the focused object's bottom-start corner, which opens its menu there with its first item
 * focused.
 */
function fromKeyboard(event: KeyboardEvent<HTMLElement>) {
  if (!(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)))
    return;
  event.preventDefault();
  const at = event.currentTarget.getBoundingClientRect();
  event.currentTarget.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: at.left + 8,
      clientY: at.bottom,
    }),
  );
}
