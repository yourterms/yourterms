import * as Menu from "@radix-ui/react-dropdown-menu";
import { type ReactNode, useRef } from "react";
import { Avatar } from "./Avatar.tsx";
import { AgentsIcon, BellIcon, GearIcon, PersonIcon } from "./icons.tsx";
import { CountBadge } from "./ListRow.tsx";
import { menuContent, menuItem, menuPadding, menuSeparator } from "./menu.ts";
import { type MessageKey, t } from "./messages.ts";
import { memberName, useProfile } from "./profile.ts";

/** The rail's destinations: what the list beside it shows. */
export type View = "agents" | "activity";

/** A count badge: none at 0, 99+ past 99 (the host counts Activity up to 100). */
export function badgeOf(count: number): string | null {
  if (count === 0) return null;
  return count > 99 ? t("activity.manyUnread") : String(count);
}

// The rail, as Slack's: 64 px on the frame, a 32 px tile per destination, its name below.
// Agents counts unread messages and open requests across agents (`agentsMark`), Activity its
// unread rows. The brand stays in the app's icon and New agent ends the agents list.
export function Rail({
  view,
  onView,
  agents,
  unreadActivity,
  close,
  foot,
}: {
  view: View;
  onView: (view: View) => void;
  agents: { count: number; waiting: number };
  unreadActivity: number;
  /** In the narrow window's drawer, its Close button, on top. */
  close: ReactNode;
  foot?: ReactNode;
}) {
  const items: {
    id: View;
    label: MessageKey;
    icon: ReactNode;
    count: number;
    /** What the count is, for screen readers. */
    counted: MessageKey;
    waiting: boolean;
  }[] = [
    {
      id: "agents",
      label: "rail.agents",
      icon: <AgentsIcon />,
      count: agents.count,
      counted: "agent.forYou",
      waiting: agents.waiting > 0,
    },
    {
      id: "activity",
      label: "rail.activity",
      icon: <BellIcon />,
      count: unreadActivity,
      counted: "activity.unreadCount",
      waiting: false,
    },
  ];
  return (
    <nav
      aria-label={t("rail.label")}
      className="flex w-16 flex-none scroll-py-1 flex-col items-center gap-2 overflow-x-hidden overflow-y-auto px-1 pt-2 pb-3"
    >
      {close && <span className="grid size-8 place-items-center">{close}</span>}
      {items.map(({ id, label, icon, count, counted, waiting }) => {
        const badge = badgeOf(count);
        const current = view === id;
        return (
          <button
            key={id}
            type="button"
            aria-current={current ? "page" : undefined}
            onClick={() => onView(id)}
            className={`group/item grid w-full justify-items-center gap-1 rounded-lg text-small ${current ? "font-semibold text-fg" : "font-medium text-fg-2"}`}
          >
            <span
              className={`relative grid size-8 place-items-center rounded-lg ${current ? "bg-window/70 text-cue ring-1 ring-fg/5" : "group-hover/item:bg-hover group-active/item:bg-press"}`}
            >
              {icon}
              {badge !== null && (
                <span
                  aria-hidden="true"
                  className="absolute -end-3 -top-2 grid"
                >
                  <CountBadge count={badge} waiting={waiting} />
                </span>
              )}
            </span>
            {t(label)}
            {badge !== null && (
              <span className="sr-only">{` ${t(counted, { count: badge })}`}</span>
            )}
          </button>
        );
      })}
      {foot !== undefined && (
        <div className="mt-auto grid justify-items-center gap-3">{foot}</div>
      )}
    </nav>
  );
}

// The member's picture at the rail's foot, as Slack's and ChatGPT's: the shared avatar of
// their profile, the person icon until they set a name. Its menu opens to the trailing side, its
// bottom on the picture's: their picture and name, then Profile and Settings…; Sign out joins it
// when accounts exist.
export function ProfileMenu({
  onProfile,
  onSettings,
}: {
  /** Each opens Settings, which gives focus back to `opener`, the picture, when it closes. */
  onProfile: (opener: HTMLElement | null) => void;
  onSettings: (opener: HTMLElement | null) => void;
}) {
  const profile = useProfile();
  const trigger = useRef<HTMLButtonElement>(null);
  // Settings takes focus as the menu closes, so the menu leaves it there.
  const chosen = useRef(false);
  const choose = (open: (opener: HTMLElement | null) => void) => () => {
    chosen.current = true;
    open(trigger.current);
  };
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger
        ref={trigger}
        aria-label={t("rail.profile", { name: memberName(profile) })}
        className="control grid size-8 place-items-center rounded-full hover:bg-hover"
      >
        <Avatar
          name={profile.name}
          color={profile.color}
          kind="person"
          size="md"
        />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          side="right"
          align="end"
          sideOffset={8}
          collisionPadding={menuPadding}
          onCloseAutoFocus={(event) => {
            if (chosen.current) event.preventDefault();
            chosen.current = false;
          }}
          className={menuContent}
        >
          <div className="flex items-center gap-2 px-2 py-2">
            <Avatar name={profile.name} color={profile.color} kind="person" />
            <span className="min-w-0 truncate font-semibold">
              {memberName(profile)}
            </span>
          </div>
          <Menu.Separator className={menuSeparator} />
          <Menu.Item className={menuItem} onSelect={choose(onProfile)}>
            <PersonIcon />
            {t("appSettings.profile")}
          </Menu.Item>
          <Menu.Item className={menuItem} onSelect={choose(onSettings)}>
            <GearIcon />
            <span className="flex-1">{t("appSettings.open")}</span>
            <span className="ps-4 text-fg-3 text-small max-[256px]:hidden">
              {t("appSettings.shortcut")}
            </span>
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
