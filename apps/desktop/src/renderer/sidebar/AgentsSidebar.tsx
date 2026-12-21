import * as Tooltip from "@radix-ui/react-tooltip";
import type { Agent } from "@yourterms/protocol";
import {
  Fragment,
  memo,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Avatar } from "../Avatar.tsx";
import type { AgentMenuTab } from "../agent/AgentMenu.tsx";
import {
  type arrange,
  badgeOf,
  foldedActivity,
  type ListedAgent,
  statusWords,
} from "../agents.ts";
import type { Connection } from "../connection.ts";
import { useHandOnFocus } from "../focus.ts";
import { IconButton } from "../IconButton.tsx";
import {
  CheckIcon,
  ChevronDownIcon,
  ErrorIcon,
  NewChatIcon,
  PlusIcon,
  Spinner,
} from "../icons.tsx";
import { CountBadge, rowFill } from "../ListRow.tsx";
import { ContextMenuOn } from "../MenuParts.tsx";
import { type MessageKey, t } from "../messages.ts";
import type { View } from "../Rail.tsx";
import { tabFocusOnly } from "../tooltip.ts";
import { ActivityList, type ActivityProps } from "./Activity.tsx";
import {
  type AgentChange,
  AgentItems,
  AgentRow,
  describeRow,
  previewOf,
  useAgentActions,
} from "./AgentRow.tsx";

export type AgentsSidebarProps = {
  /** The workspace whose folds the list remembers. */
  runnerId: string | null;
  /** The host's agents; null until the first list arrives. */
  agents: Agent[] | null;
  /** The agents in the list's order, with their chats and statuses (`arrange`). */
  groups: ReturnType<typeof arrange>;
  /** The agent whose chat is shown. */
  selectedAgentId: string | null;
  /** New message is open and no agent is chosen in it yet. */
  composing: boolean;
  connection: Connection;
  onNewMessage: () => void;
  onSelectAgent: (agentId: string) => void;
  /** Opens New agent. */
  onNewAgent: () => void;
  /** Resolves the changed agent, or the catalogue key of why not. */
  onUpdateAgent: (
    agentId: string,
    change: AgentChange,
  ) => Promise<Agent | MessageKey>;
  /** Resolves null once the agent is gone, or the catalogue key of why not. */
  onDeleteAgent: (agentId: string) => Promise<MessageKey | null>;
  /** Resolves null once the agent's chat is empty again, or the catalogue key of why not. */
  onResetChat: (agentId: string) => Promise<MessageKey | null>;
  /** Opens the agent's details on a tab: Settings, Routines, Connections, Memory or Skills. */
  onOpenAgentMenu: (
    agentId: string,
    tab: AgentMenuTab,
    from?: HTMLElement | null,
  ) => void;
  /** Activity's rows and count. */
  activity: ActivityProps["activity"];
  onOpenActivity: ActivityProps["onOpen"];
  onActivityAction: ActivityProps["onAction"];
  onReadAllActivity: () => void;
  onMoreActivity: ActivityProps["onMore"];
  /** The list the rail shows, kept by the App so it outlives the narrow window's drawer. */
  view: View;
  /** The agents list is collapsed to a strip of avatars; Activity shows in full. */
  collapsed: boolean;
  /** Where the Activity list was scrolled to, kept likewise. */
  activityScroll: { current: number };
  /** The Activity row the member opened last, shown selected. */
  openedRow: number | null;
};

const sectionNames = {
  listed: "sidebar.label",
  hidden: "agent.hiddenGroup",
  archived: "agent.archivedGroup",
} as const;
type Section = keyof typeof sectionNames;
const sections = Object.keys(sectionNames) as Section[];

const listPanel =
  "workspace-list @container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl ring-1 ring-fg/5";

// The list beside the rail, as Slack's: a 48 px header with the title and its actions, then
// its rows. Agents: every agent in one list, as Grok Bot lists its Bots, the primary agent set
// apart at the top, then the pinned ones, then by latest activity; hidden and archived agents in
// groups of their own; New message in the header, as Slack's compose icon, and New agent as a
// quiet row at the end of the list. Activity: what the member would otherwise miss (Activity.tsx),
// with Mark all as read in the header while any row is unread. The host and the assistant's
// language are in Settings, so the list has no footer.
// Memoized: it re-renders when the list, the selection or the connection changes, never for a
// streaming reply.
export const AgentsSidebar = memo(function AgentsSidebar(
  props: AgentsSidebarProps,
) {
  const { agents, connection, groups } = props;
  const { view, activityScroll } = props;
  const panel = useRef<HTMLDivElement>(null);
  // The Activity list opens where the member left it.
  useLayoutEffect(() => {
    if (view === "activity" && panel.current)
      panel.current.scrollTop = activityScroll.current;
  }, [view, activityScroll]);
  const newAgent = useRef<HTMLButtonElement>(null);
  const ready = connection === "ready";
  const title = view === "agents" ? "sidebar.label" : "activity.heading";

  // The sidebar is keyed by host. Keep Hidden and Archived closed until explicitly opened.
  const key = (section: Section) =>
    `agentsListFolded:${props.runnerId}:${section}`;
  const [folded, setFolded] = useState(() => ({
    listed: localStorage.getItem(key("listed")) === "true",
    hidden: localStorage.getItem(key("hidden")) !== "false",
    archived: localStorage.getItem(key("archived")) !== "false",
  }));
  function fold(section: Section, closed: boolean, all = false) {
    const next = { ...folded };
    for (const name of all ? sections : [section]) {
      if (!groups[name].length || next[name] === closed) continue;
      next[name] = closed;
      localStorage.setItem(key(name), String(closed));
    }
    setFolded(next);
  }

  if (view === "agents" && props.collapsed)
    return <Strip rows={groups.listed} ready={ready} {...props} />;

  return (
    <nav aria-label={t(title)} className={listPanel}>
      <header className="flex h-12 flex-none items-center gap-1 border-line border-b ps-4 pe-2">
        <h2 className="title me-auto truncate">
          {t(view === "agents" ? "app.name" : title)}
        </h2>
        {view === "agents" ? (
          <IconButton
            label={t("newMessage.open")}
            aria-pressed={props.composing}
            onClick={props.onNewMessage}
            className="aria-pressed:bg-selected"
          >
            <NewChatIcon />
          </IconButton>
        ) : (
          props.activity.unread > 0 && (
            <button
              type="button"
              title={t("activity.markAllRead")}
              onClick={() => {
                // The button goes once nothing is unread: focus moves to the first row first.
                panel.current?.querySelector<HTMLElement>("li button")?.focus();
                props.onReadAllActivity();
              }}
              className="control grid h-8 flex-none place-items-center rounded-lg px-2 font-semibold text-fg-2 text-ui hover:bg-hover hover:text-fg"
            >
              <span className="@max-[212px]:sr-only">
                {t("activity.markAllRead")}
              </span>
              <span className="@min-[212px]:hidden">
                <CheckIcon />
              </span>
            </button>
          )
        )}
      </header>
      <div
        ref={panel}
        onScroll={(event) => {
          if (view === "activity")
            activityScroll.current = event.currentTarget.scrollTop;
        }}
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2 pt-2 pb-3"
      >
        {view === "activity" ? (
          <ActivityList
            activity={props.activity}
            agents={agents}
            onOpen={props.onOpenActivity}
            onAction={props.onActivityAction}
            onMore={props.onMoreActivity}
            openedRow={props.openedRow}
          />
        ) : agents === null ? (
          <Note>{t("agent.loading")}</Note>
        ) : (
          sections.map((section) => (
            <Fragment key={section}>
              <AgentList
                section={section}
                folded={folded[section]}
                onFold={(closed, all) => fold(section, closed, all)}
                rows={groups[section]}
                ready={ready}
                returnFocus={newAgent}
                {...props}
              />
              {section === "listed" && (
                <button
                  ref={newAgent}
                  type="button"
                  aria-disabled={!ready}
                  onClick={() => ready && props.onNewAgent()}
                  className="grid h-8 w-full grid-cols-[24px_minmax(0,1fr)] items-center gap-2 rounded-row px-2 text-start text-fg-2 text-ui hover:bg-hover hover:text-fg active:bg-press focus-visible:-outline-offset-2 aria-disabled:text-fg-3 aria-disabled:hover:bg-transparent"
                >
                  <span className="grid place-items-center">
                    <PlusIcon />
                  </span>
                  {t("agent.new")}
                </button>
              )}
            </Fragment>
          ))
        )}
      </div>
    </nav>
  );
});

function Note({ children }: { children: ReactNode }) {
  return <p className="px-2 py-3 text-fg-2">{children}</p>;
}

type ListProps = Omit<AgentsSidebarProps, "groups"> & {
  section: Section;
  folded: boolean;
  onFold: (closed: boolean, all?: boolean) => void;
  rows: ListedAgent[];
  ready: boolean;
  /** Where focus goes once an agent is deleted, hidden or archived. */
  returnFocus: RefObject<HTMLElement | null>;
};

// The agents of a group in their order; the primary agent leads the list, apart from the others
// below a divider, as Grok Bot sets its primary Bot apart at the top of its sidebar.
function AgentList({ section, folded, onFold, rows, ...props }: ListProps) {
  if (!rows.length) return null;
  const current = props.composing ? null : props.selectedAgentId;
  const activity = folded ? foldedActivity(rows, current) : null;
  const shown = folded
    ? rows.filter(({ agent }) => agent.id === current)
    : rows;
  const id = `agents-${section}`;
  return (
    <section className="not-first:mt-3 [@media(max-height:745px)]:not-first:mt-1">
      <button
        type="button"
        aria-expanded={!folded}
        aria-controls={id}
        title={activity?.description || undefined}
        aria-description={activity?.description || undefined}
        onClick={(event) => onFold(!folded, event.altKey)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          onFold(event.key === "ArrowLeft");
        }}
        className={`flex h-7 w-full items-center gap-2 rounded-row px-2 text-small hover:bg-hover hover:text-fg focus-visible:-outline-offset-2 ${activity?.description ? "font-bold text-fg" : "font-semibold text-fg-2"}`}
      >
        <span
          className={`grid size-6 flex-none place-items-center transition-transform duration-150 ease-out ${folded ? "-rotate-90" : ""}`}
        >
          <ChevronDownIcon />
        </span>
        <span className="truncate">
          {t(sectionNames[section], { count: String(rows.length) })}
        </span>
        {activity && activity.waiting > 0 && (
          <span aria-hidden="true" className="ms-auto">
            <CountBadge count={activity.waiting} />
          </span>
        )}
      </button>
      <ul id={id} className="grid grid-cols-1">
        {shown.map(({ agent, chat, status }) => (
          <Fragment key={agent.id}>
            <AgentRow
              agent={agent}
              chat={chat}
              {...status}
              selected={current === agent.id}
              ready={props.ready}
              returnFocus={props.returnFocus}
              onSelectAgent={props.onSelectAgent}
              onUpdateAgent={props.onUpdateAgent}
              onDeleteAgent={props.onDeleteAgent}
              onResetChat={props.onResetChat}
              onOpenAgentMenu={props.onOpenAgentMenu}
            />
            {agent.primary && shown.length > 1 && (
              <li aria-hidden="true" className="mx-2 my-2 h-px bg-line" />
            )}
          </Fragment>
        ))}
      </ul>
    </section>
  );
}

// The collapsed list, as Grok Bot's narrow rail of avatars: a 56 px strip with New message in its
// header and one tile per agent of the list, in its order, the agent's avatar with the row's marks
// on its trailing corners (`TileMarks`), the primary agent's set apart by a short divider, then a
// + tile for New agent. The tooltip gives the name and its status line;
// the accessible name is the full row's. Hidden and archived agents are not in it.
function Strip({
  rows,
  ready,
  ...props
}: Omit<AgentsSidebarProps, "groups"> & {
  rows: ListedAgent[];
  ready: boolean;
}) {
  const newAgent = useRef<HTMLButtonElement>(null);
  return (
    <nav
      aria-label={t("sidebar.label")}
      className={`${listPanel} items-center`}
    >
      <header className="grid h-12 w-full flex-none place-items-center border-line border-b">
        <IconButton
          label={t("newMessage.open")}
          side="right"
          aria-pressed={props.composing}
          onClick={props.onNewMessage}
          className="aria-pressed:bg-selected"
        >
          <NewChatIcon />
        </IconButton>
      </header>
      <ul className="grid min-h-0 w-full flex-1 content-start justify-items-center gap-1 overflow-y-auto overflow-x-hidden px-1 py-2">
        {rows.map((row) => (
          <Fragment key={row.agent.id}>
            <Tile
              {...row}
              {...props}
              ready={ready}
              selected={
                props.selectedAgentId === row.agent.id && !props.composing
              }
              returnFocus={newAgent}
            />
            {/* The primary agent set apart, as in the full list. */}
            {row.agent.primary && rows.length > 1 && (
              <li aria-hidden="true" className="my-1 h-px w-6 bg-line" />
            )}
          </Fragment>
        ))}
        {/* New agent ends the strip as its row ends the full list. */}
        <li>
          <IconButton
            ref={newAgent}
            label={t("agent.new")}
            side="right"
            aria-disabled={!ready}
            onClick={() => ready && props.onNewAgent()}
            className="size-10 focus-visible:-outline-offset-2 aria-disabled:text-fg-3 aria-disabled:hover:bg-transparent"
          >
            <PlusIcon />
          </IconButton>
        </li>
      </ul>
    </nav>
  );
}

// An agent's tile in the strip: right-click or Shift+F10 opens the agent's menu, the same as its
// row's, one menu per object.
function Tile({
  agent,
  chat,
  status,
  selected,
  ready,
  returnFocus,
  ...props
}: ListedAgent &
  Pick<
    AgentsSidebarProps,
    | "onSelectAgent"
    | "onUpdateAgent"
    | "onDeleteAgent"
    | "onResetChat"
    | "onOpenAgentMenu"
  > & {
    selected: boolean;
    ready: boolean;
    returnFocus: RefObject<HTMLElement | null>;
  }) {
  const tile = useRef<HTMLButtonElement>(null);
  const { setAsking, quick, dialogs, alert } = useAgentActions({
    agent,
    onChange: (update) => props.onUpdateAgent(agent.id, update),
    onResetChat: () => props.onResetChat(agent.id),
    onDelete: () => props.onDeleteAgent(agent.id),
    returnFocus,
    trigger: tile,
  });
  // As the row's: hidden, archived or deleted, it hands focus on as it goes (`focus.ts`).
  const handOn = useHandOnFocus(() => returnFocus.current);
  const words = statusWords(status);
  const tip = [
    agent.name,
    words.length > 0 ? words.join(", ") : previewOf(chat),
  ]
    .filter((line) => line !== "")
    .join("\n");
  // As it was when it opened, so it does not change while it shows (as the row's `title`).
  const [shownTip, setShownTip] = useState(tip);
  return (
    <li {...handOn} className="relative">
      <Tooltip.Provider delayDuration={300}>
        <Tooltip.Root onOpenChange={(open) => open && setShownTip(tip)}>
          <ContextMenuOn
            items={
              <AgentItems
                agent={agent}
                ready={ready}
                onQuick={quick}
                onAsk={setAsking}
                onOpenTab={(tab) =>
                  props.onOpenAgentMenu(agent.id, tab, tile.current)
                }
              />
            }
          >
            <Tooltip.Trigger asChild onFocus={tabFocusOnly}>
              <button
                ref={tile}
                type="button"
                aria-label={describeRow(agent, chat, status).join(", ")}
                aria-current={selected ? "page" : undefined}
                onClick={() => props.onSelectAgent(agent.id)}
                className={`relative grid size-10 place-items-center rounded-row focus-visible:-outline-offset-2 ${rowFill(selected)}`}
              >
                <Avatar name={agent.name} color={agent.color} kind="agent" />
                <TileMarks status={status} />
              </button>
            </Tooltip.Trigger>
          </ContextMenuOn>
          <Tooltip.Portal>
            <Tooltip.Content
              side="right"
              sideOffset={6}
              className="z-50 max-w-64 whitespace-pre-line rounded-lg bg-fg px-3 py-1 font-medium text-ui text-window animate-fade-in"
            >
              {shownTip}
            </Tooltip.Content>
          </Tooltip.Portal>
        </Tooltip.Root>
      </Tooltip.Provider>
      {alert && (
        <div className="absolute start-12 top-0 z-10 w-64 rounded-xl border border-line-strong bg-card pt-1 shadow-lg">
          {alert}
        </div>
      )}
      {dialogs}
    </li>
  );
}

// A tile's marks on its two trailing corners, never on the initials, each ringed in the strip's
// ground: on top the agent row's count of unread messages and open requests;
// below, the error mark while failed, else the turning ring while a turn or
// background work runs.
function TileMarks({ status }: { status: ListedAgent["status"] }) {
  const top = topMark(status);
  const bottom = status.failed ? (
    <ErrorIcon />
  ) : status.working || status.runningTasks > 0 ? (
    <span className="grid text-fg-2">
      <Spinner small />
    </span>
  ) : null;
  const corner =
    "absolute end-0 grid place-items-center rounded-full bg-sidebar ring-2 ring-sidebar [&>svg]:size-3";
  return (
    <>
      {top && <span className={`${corner} top-0`}>{top}</span>}
      {bottom && <span className={`${corner} bottom-0`}>{bottom}</span>}
    </>
  );
}

function topMark(status: ListedAgent["status"]): ReactNode {
  const count = badgeOf(status);
  return count > 0 ? (
    <CountBadge count={count} waiting={status.waiting > 0} />
  ) : null;
}
