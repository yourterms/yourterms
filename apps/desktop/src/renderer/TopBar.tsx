import { type ReactNode, useEffect, useRef, useState } from "react";
import type { AppMenu, MenuCommand } from "../preload/bridge.ts";
import { IconButton } from "./IconButton.tsx";
import { MenuIcon, SearchIcon } from "./icons.tsx";
import { t } from "./messages.ts";
import { useStable } from "./useStable.ts";
import { viewer } from "./viewer/store.ts";

declare global {
  interface Window {
    /** The application menu, exposed by src/preload/preload.ts. */
    appMenu: AppMenu;
  }
}

/** Set by vite.renderer.config.ts: `<branch> @ <commit>` in a debug build, else null. */
declare const YOURTERMS_DEBUG_BUILD: string | null;

const isMac = navigator.userAgent.includes("Mac");

/** Carries out the application menu's commands that `handlers` has, while mounted. */
export function useMenuCommands(
  handlers: Partial<Record<MenuCommand, () => void>>,
): void {
  const latest = useRef(handlers);
  latest.current = handlers;
  // While the file viewer is open its commands wait, as the keys' shortcuts do (`isShortcut`), so
  // nothing changes behind it: the menu's accelerators reach the window as commands, not keys.
  useEffect(
    () =>
      window.appMenu.onCommand((command) => {
        if (viewer.opened() === null) latest.current[command]?.();
      }),
    [],
  );
}

// The window's own top bar, as Slack's and Claude's on Windows and Linux: 40 px on the rail's
// ground, draggable, with the menu button (☰) and the list toggle at its leading edge, a debug
// build's label, Slack's search field centred in the bar, and the update button at its trailing
// end; the system's window controls sit over that end, which its padding keeps clear.
// On macOS the menu stays in the system's menu bar and the traffic lights take the leading 78 px.
export function TopBar({
  toggle,
  address,
  onSearch,
  update = null,
}: {
  /** The list toggle, placed after the menu button; null on the first screen, which has no list. */
  toggle: ReactNode;
  /** The host's address, named in a debug build's label. */
  address: string | null;
  /** Opens Search across agents; null on the first screen, before there is a host to search. */
  onSearch: (() => void) | null;
  /** The app's update button (UpdateButton.tsx), in the agents view. */
  update?: ReactNode;
}) {
  return (
    <header className="grid h-10 flex-none grid-cols-[minmax(76px,1fr)_minmax(0,min(560px,44vw))_minmax(max-content,1fr)] items-center gap-2 [app-region:drag] max-[639.98px]:grid-cols-[minmax(76px,1fr)_auto_auto] [&_button]:[app-region:no-drag]">
      {/* Keep the space for the system controls in the outer columns, so search
          stays centred in the window whichever side the controls are on. */}
      <div
        className="flex min-w-0 items-center gap-1"
        style={{
          paddingInlineStart: isMac
            ? "78px"
            : "max(8px, env(titlebar-area-x, 0px))",
        }}
      >
        {!isMac && <MenuButton />}
        {toggle}
        {YOURTERMS_DEBUG_BUILD !== null && (
          <span className="ms-1 truncate text-fg-2 text-small">
            {`Debug · ${address ?? t("host.name")} · ${YOURTERMS_DEBUG_BUILD}`}
          </span>
        )}
      </div>
      {onSearch && <SearchField onSearch={onSearch} />}
      <div
        className="col-start-3 flex items-center justify-end gap-2"
        style={{
          paddingInlineEnd:
            "calc(8px + 100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw))",
        }}
      >
        {update}
        {onSearch && (
          <span className="min-[640px]:hidden">
            <IconButton
              label={t("search.field")}
              side="bottom"
              onClick={onSearch}
            >
              <SearchIcon />
            </IconButton>
          </span>
        )}
      </div>
    </header>
  );
}

// ☰ opens the application menu at its bottom-leading corner, so its menus are the system's own;
// the button shows its pressed fill while the menu is open and takes focus back once it closes.
// F10 opens it from the keyboard, as it opens a menu bar on Windows and GNOME.
function MenuButton() {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const show = useStable(async () => {
    const box = button.current?.getBoundingClientRect();
    if (!box || open) return;
    setOpen(true);
    await window.appMenu.open(box.left, box.bottom);
    setOpen(false);
    button.current?.focus();
  });
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "F10" || event.altKey || event.ctrlKey) return;
      event.preventDefault();
      void show();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [show]);
  return (
    <IconButton
      ref={button}
      label={t("topBar.menu")}
      side="bottom"
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={show}
      className="aria-expanded:bg-press"
    >
      <MenuIcon />
    </IconButton>
  );
}

// A button that looks like a field, as Slack's top bar search: it opens Search across agents.
// Below 640 px of window width the bar's trailing end has a search icon button in its place.
function SearchField({ onSearch }: { onSearch: () => void }) {
  return (
    <button
      type="button"
      onClick={onSearch}
      className="control @container flex h-8 min-w-0 items-center gap-2 rounded-lg bg-window/65 ps-3 pe-2 text-fg-2 text-ui inset-shadow-[0_1px_0_var(--color-window)] ring-1 ring-fg/5 hover:bg-window max-[639.98px]:hidden dark:bg-fg/5 dark:inset-shadow-[0_1px_0_var(--color-hover)] dark:hover:bg-fg/10"
    >
      <SearchIcon />
      <span className="min-w-0 flex-1 truncate text-start">
        {t("search.field")}
      </span>
      <span
        aria-hidden="true"
        className="flex-none text-small @max-[280px]:hidden"
      >
        {t("search.shortcut")}
      </span>
    </button>
  );
}
