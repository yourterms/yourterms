import * as Dialog from "@radix-ui/react-dialog";
import {
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { IconButton } from "./IconButton.tsx";
import { CloseIcon, SidebarIcon } from "./icons.tsx";
import { CountBadge } from "./ListRow.tsx";
import { dialogOverlay } from "./look.ts";
import { t } from "./messages.ts";
import { badgeOf } from "./Rail.tsx";
import { clampWidth, Splitter, savedWidth } from "./Splitter.tsx";
import { TopBar, useMenuCommands } from "./TopBar.tsx";

/** What the sidebar gets from the shell. */
export type Nav = {
  /**
   * Closes the drawer once the user opened a chat from it, and then calls `focus` to move focus
   * into the chat instead of back to the toggle. Without an open drawer it does nothing.
   */
  dismiss: (focus: () => void) => void;
  /** The drawer's Close button, for the top of the rail while the rail is in the drawer. */
  close: ReactNode;
  /** The list shows as its collapsed strip. */
  collapsed: boolean;
};

// Below 760 CSS px (after zoom) the chats move into a modal drawer, and Settings lists its
// sections on a page of their own.
export const narrowWidth = matchMedia("(max-width: 759.98px)");
const isMac = navigator.userAgent.includes("Mac");

/**
 * The app's shortcut `key` with the platform's modifier alone, ⌘ on macOS (where Ctrl with a
 * letter edits text) and Ctrl elsewhere; never while a dialog other than the drawer is open,
 * which owns the keys meanwhile.
 */
export function isShortcut(event: KeyboardEvent, key: string): boolean {
  const modifier = isMac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  return (
    modifier &&
    !event.altKey &&
    !event.shiftKey &&
    event.key === key &&
    document.querySelector('[role="dialog"]:not([data-drawer])') === null
  );
}
const collapsedKey = "agentsListCollapsed";
/** The list's column, which its handle controls. */
const listId = "agents-list-pane";
const widthKey = "agentsListWidth";

/**
 * The agents list's width: 248 px at first, 180 to 450 px as Slack's sidebar.
 */
const listBounds = { initial: 248, min: 180, max: 450 };
/** The collapsed strip, including its edge. */
const stripWidth = 57;
/** The rail, the gap after the list and the frame along the far edge. */
const frameWidth = 64 + 4 + 4;
/**
 * The least the conversation keeps beside the list: the chat's 440 px, and with the thread pane
 * beside it the chat's 300 px there and the pane's least 320 px (App.tsx's `Split`).
 */
const conversationWidth = { alone: 440, withThread: 300 + 4 + 320 };

// The window's layout, as Slack's:
// the top bar across the window, the rail under it at the leading edge, and beside the rail the
// list of its choice, as wide as the member drags it, and the conversation on separate surfaces.
// The top bar's toggle collapses the agents list to a strip of avatars, and so does dragging
// its border past half its least width, as Telegram
// Desktop's chat list; dragging the strip's border out brings the list back. It stays so
// across launches; below 760 px the rail and the full list move into a drawer of 320 px, which the
// toggle opens and a selection, Escape or Close dismisses. The view brings its shortcuts, such as
// the agents view's Ctrl+N for New message and Ctrl+K for Search across agents.
export function Shell({
  shortcuts,
  address,
  onSearch,
  waiting,
  update,
  rail,
  list,
  collapsible,
  banner,
  threadBeside,
  children,
}: {
  /** The view's shortcuts, by the key pressed with the platform's modifier (`isShortcut`). */
  shortcuts: Record<string, (nav: Nav) => void>;
  /** The host's address, for a debug build's label in the top bar. */
  address: string | null;
  /** Opens Search across agents, from the top bar's search field. */
  onSearch: (nav: Nav) => void;
  /** Open requests across agents, for the toggle when the rail is hidden. */
  waiting: number;
  /** The top bar's update button. */
  update?: ReactNode;
  rail: (nav: Nav) => ReactNode;
  /** The list of the rail's choice. */
  list: (nav: Nav) => ReactNode;
  /** The list can collapse to its strip: the agents list can, Activity always shows in full. */
  collapsible: boolean;
  /** Across the top of the panel, above the list and the conversation: the connection banner. */
  banner: ReactNode;
  /** The thread pane shows beside the chat, so the conversation needs room for both. */
  threadBeside: boolean;
  /** The conversation, rendered in the panel beside the list. */
  children: () => ReactNode;
}) {
  const narrow = useSyncExternalStore(
    subscribeNarrow,
    () => narrowWidth.matches,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { listCollapsed, collapse, shownWidth, handle } = useListWidth(
    threadBeside,
    collapsible,
  );
  const collapsed = !narrow && shownWidth === stripWidth;
  const toggleButton = useRef<HTMLButtonElement>(null);
  // Where focus goes once the drawer has closed after a selection.
  const focusAfter = useRef<(() => void) | null>(null);
  const shown = narrow ? drawerOpen : !listCollapsed;

  // Widening the window past the drawer's range closes it.
  if (!narrow && drawerOpen) setDrawerOpen(false);

  function show(open: boolean) {
    if (narrow) setDrawerOpen(open);
    else collapse(!open);
  }

  // The same object until one of its parts changes, so the list re-renders only then.
  const nav: Nav = useMemo(
    () => ({
      dismiss(focus) {
        if (!narrow || !drawerOpen) return;
        focusAfter.current = focus;
        setDrawerOpen(false);
      },
      close: narrow && (
        <Dialog.Close asChild>
          <IconButton label={t("nav.close")} side="bottom" className="size-8">
            <CloseIcon />
          </IconButton>
        </Dialog.Close>
      ),
      collapsed,
    }),
    [narrow, drawerOpen, collapsed],
  );
  // The parts the view renders, made again only when they change, so a drag's moves, which
  // render the shell, leave the list and the conversation alone.
  const railPart = useMemo(() => rail(nav), [rail, nav]);
  const listPart = useMemo(() => list(nav), [list, nav]);
  const content = useMemo(() => children(), [children]);

  // On a wide window the toggle collapses the agents list, so it waits while Activity shows; View ›
  // Collapse agents list follows it.
  const toggleWaits = !narrow && !collapsible;
  useEffect(
    () =>
      window.appMenu.setItem("listCollapsed", {
        enabled: !toggleWaits,
        checked: listCollapsed,
      }),
    [listCollapsed, toggleWaits],
  );
  useMenuCommands({ toggleList: () => !toggleWaits && show(!shown) });

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const action = Object.entries(shortcuts).find(([key]) =>
        isShortcut(event, key),
      )?.[1];
      if (action === undefined) return;
      event.preventDefault();
      action(nav);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const label = t(toggleLabels[narrow ? "drawer" : "list"][shown ? 1 : 0]);
  const badge = narrow && !shown ? badgeOf(waiting) : null;
  const toggle = (
    <IconButton
      ref={toggleButton}
      label={
        badge === null
          ? label
          : `${label}, ${t("agent.waiting", { count: String(waiting) })}`
      }
      className="relative max-[759.98px]:me-6"
      side="bottom"
      disabled={toggleWaits}
      aria-expanded={shown}
      onClick={() => show(!shown)}
    >
      <SidebarIcon />
      {badge !== null && (
        <span
          aria-hidden="true"
          className="absolute start-6 top-0 grid [app-region:no-drag]"
        >
          <CountBadge count={badge} />
        </span>
      )}
    </IconButton>
  );

  return (
    <div className="workspace-frame grid h-screen grid-rows-[40px_minmax(0,1fr)] overflow-hidden">
      <TopBar
        toggle={toggle}
        address={address}
        onSearch={() => onSearch(nav)}
        update={update}
      />
      <div className="flex min-h-0 pe-1 pb-1 max-[759.98px]:ps-1">
        {!narrow && railPart}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          {banner}
          <div
            className="grid min-h-0 flex-1 gap-1"
            style={{
              gridTemplateColumns: narrow
                ? "minmax(0,1fr)"
                : `${shownWidth}px minmax(0,1fr)`,
            }}
          >
            {!narrow && (
              <div id={listId} className="relative flex min-h-0">
                {listPart}
                <Splitter label={t("nav.resizeList")} {...handle} />
              </div>
            )}
            {content}
          </div>
        </div>
      </div>

      <Dialog.Root open={narrow && drawerOpen} onOpenChange={setDrawerOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className={`${dialogOverlay} z-40`} />
          <Dialog.Content
            data-drawer=""
            aria-describedby={undefined}
            // Radix parks focus on the drawer when a focused row goes away.
            // From the selected rail button both Tab directions stay inside, even
            // while the closing dialog still has the drawer's focus trap paused.
            onFocus={(event) => {
              if (event.target === event.currentTarget)
                event.currentTarget
                  .querySelector<HTMLElement>('[aria-current="page"]')
                  ?.focus();
            }}
            onCloseAutoFocus={(event) => {
              // After a selection focus goes into the chat; otherwise back to the toggle, which
              // Radix does not do itself as the toggle is not a Dialog.Trigger.
              event.preventDefault();
              const focus = focusAfter.current;
              focusAfter.current = null;
              if (focus) focus();
              else toggleButton.current?.focus();
            }}
            // Below the top bar, whose drag region would take clicks meant for the drawer.
            className="fixed start-0 top-10 bottom-0 z-50 flex w-[min(320px,calc(100vw-16px))] rounded-e-xl bg-frame py-1 pe-1 shadow-xl"
          >
            <Dialog.Title className="sr-only">
              {t("sidebar.label")}
            </Dialog.Title>
            {railPart}
            <div className="flex min-w-0 flex-1">{listPart}</div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

// The agents list's width and whether it is collapsed: the member's width, kept within
// its bounds and the room the conversation keeps beside it, and the collapsed strip's while the
// list can collapse. A drag shows its own width until it ends, the strip's once past the snap;
// one that ends on the strip collapses the list, one that ends beside it expands it.
// `listCollapsed` is what shows, a drag's snap included, so the top bar's toggle says so too.
function useListWidth(threadBeside: boolean, collapsible: boolean) {
  const [listCollapsed, setListCollapsed] = useState(
    () => localStorage.getItem(collapsedKey) === "true",
  );
  const [saved, setSaved] = useState(() =>
    savedWidth(localStorage, widthKey, listBounds),
  );
  const [dragged, setDragged] = useState<number | null>(null);
  const windowWidth = useSyncExternalStore(subscribeResize, () => innerWidth);
  const reserved = conversationWidth[threadBeside ? "withThread" : "alone"];
  const bounds = {
    ...listBounds,
    max: clampWidth(windowWidth - frameWidth - reserved, listBounds),
  };
  // Only a list that can collapse is at the strip's width, a drag snapping there only then.
  const width = dragged ?? (collapsible && listCollapsed ? stripWidth : saved);
  const shownWidth =
    width === stripWidth ? stripWidth : clampWidth(width, bounds);
  function collapse(value: boolean) {
    setListCollapsed(value);
    localStorage.setItem(collapsedKey, String(value));
  }
  return {
    listCollapsed:
      dragged === null || !collapsible ? listCollapsed : width === stripWidth,
    collapse,
    shownWidth,
    handle: {
      width: shownWidth,
      bounds,
      collapse: collapsible
        ? { width: stripWidth, toggle: () => collapse(!listCollapsed) }
        : undefined,
      controls: listId,
      onPreview: setDragged,
      onCommit: (next: number) => {
        if (collapsible) collapse(next === stripWidth);
        if (next === stripWidth) return;
        setSaved(next);
        localStorage.setItem(widthKey, String(next));
      },
    },
  };
}

// The toggle's label, hidden and shown: below 760 px it opens the drawer, as a sidebar toggle does.
const toggleLabels = {
  list: ["nav.expand", "nav.collapse"],
  drawer: ["nav.openSidebar", "nav.closeSidebar"],
} as const;

function subscribeResize(onChange: () => void): () => void {
  addEventListener("resize", onChange);
  return () => removeEventListener("resize", onChange);
}

function subscribeNarrow(onChange: () => void): () => void {
  narrowWidth.addEventListener("change", onChange);
  return () => narrowWidth.removeEventListener("change", onChange);
}
