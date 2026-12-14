import * as Menu from "@radix-ui/react-dropdown-menu";
import { type ReactNode, useRef } from "react";
import { Avatar } from "./Avatar.tsx";
import { AgentsIcon, BellIcon, GearIcon, PersonIcon } from "./icons.tsx";
import { menuContent, menuItem, menuSeparator } from "./menu.ts";
import { type MessageKey, t } from "./messages.ts";
import { memberName, useProfile } from "./profile.ts";

/** The rail's destinations: what the list beside it shows. */
export type View = "agents" | "activity";

/** A count badge: none at 0, 99+ past 99 (the host counts Activity up to 100). */
export function badgeOf(count: number): string | null {
  if (count === 0) return null;
  return count > 99 ? t("activity.manyUnread") : String(count);
}

// The rail, as Slack's: 64 px on the top
// bar's ground, one item per destination, a 36 × 32 px tile with its icon and its name under it and
// a mark on the tile's corner: Agents, as Slack's DMs, with the count badge of what waits on the
// member in every agent's row added up (`agentsMark`), else a dot while an agent is unread, as a
// strip tile; and Activity with the count of its unread rows. Later destinations join the same
// column. `foot` holds what sits at its foot. Its top stays empty: the brand is in the app's
// icon (icon/), and New agent ends the agents list.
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
  agents: { waiting: number; unread: boolean };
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
    dot?: boolean;
  }[] = [
    {
      id: "agents",
      label: "rail.agents",
      icon: <AgentsIcon />,
      count: agents.waiting,
      counted: "agent.waiting",
      dot: agents.unread,
    },
    {
      id: "activity",
      label: "rail.activity",
      icon: <BellIcon />,
      count: unreadActivity,
      counted: "activity.unreadCount",
    },
  ];
  return (
    <nav
      aria-label={t("rail.label")}
      className="flex w-16 flex-none flex-col items-center gap-1 bg-surface-2 pt-1 pb-3"
    >
      {close && (
        <span className="mb-2 grid h-8 w-9 place-items-center">{close}</span>
      )}
      {items.map(({ id, label, icon, count, counted, dot }) => {
        const badge = badgeOf(count);
        const current = view === id;
        return (
          <button
            key={id}
            type="button"
            aria-current={current ? "page" : undefined}
            onClick={() => onView(id)}
            className={`group/item grid w-14 justify-items-center gap-0.5 rounded-md py-0.5 font-medium text-small ${current ? "text-fg" : "text-fg-2"}`}
          >
            <span
              className={`relative grid h-8 w-9 place-items-center rounded-lg [&>svg]:size-5 ${current ? "bg-selected group-hover/item:bg-selected-hover group-active/item:bg-selected-press" : "group-hover/item:bg-hover group-active/item:bg-press"}`}
            >
              {icon}
              {badge !== null && (
                <span
                  aria-hidden="true"
                  className="absolute -end-1.5 -top-1 grid h-4 min-w-4 place-items-center rounded-full bg-fg px-1 font-bold text-[10px] text-window leading-none ring-2 ring-surface-2"
                >
                  {badge}
                </span>
              )}
              {badge === null && dot && (
                <span
                  aria-hidden="true"
                  className="absolute end-0 top-0 size-2 rounded-full bg-fg ring-2 ring-surface-2"
                />
              )}
            </span>
            {t(label)}
            {badge !== null ? (
              <span className="sr-only">{` ${t(counted, { count: badge })}`}</span>
            ) : (
              dot && <span className="sr-only">{` ${t("agent.unread")}`}</span>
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
        className="control rounded-full"
      >
        <Avatar name={profile.name} color={profile.color} kind="person" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          side="right"
          align="end"
          sideOffset={8}
          collisionPadding={8}
          onCloseAutoFocus={(event) => {
            if (chosen.current) event.preventDefault();
            chosen.current = false;
          }}
          className={menuContent}
        >
          <div className="flex items-center gap-2.5 px-2 py-1.5">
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
            <span className="ps-4 text-fg-3 text-small">
              {t("appSettings.shortcut")}
            </span>
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
