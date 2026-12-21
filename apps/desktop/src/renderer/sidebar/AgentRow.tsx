import type { Agent, ClientParams, Thread } from "@yourterms/protocol";
import {
  memo,
  type ReactNode,
  type RefObject,
  useId,
  useRef,
  useState,
} from "react";
import { Avatar } from "../Avatar.tsx";
import type { AgentMenuTab } from "../agent/AgentMenu.tsx";
import {
  type AgentStatus,
  badgeOf,
  type ListedAgent,
  statusWords,
  timeOf,
} from "../agents.ts";
import { useHandOnFocus } from "../focus.ts";
import { IconButton } from "../IconButton.tsx";
import {
  ArchiveIcon,
  BackgroundIcon,
  ConnectionIcon,
  EraserIcon,
  ErrorIcon,
  EyeIcon,
  HideIcon,
  MemoryIcon,
  MoreIcon,
  PinIcon,
  RestoreIcon,
  RoutineIcon,
  SkillIcon,
  SlidersIcon,
  Spinner,
  StarIcon,
  TrashIcon,
} from "../icons.tsx";
import { CountBadge, ListRow, listRowFrame } from "../ListRow.tsx";
import {
  ContextMenuOn,
  DropdownOn,
  MenuItem,
  MenuReason,
  MenuSeparator,
} from "../MenuParts.tsx";
import { type MessageKey, t } from "../messages.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";

export type AgentChange = Omit<ClientParams<"agent/update">, "agentId">;

export type AgentRowProps = Omit<ListedAgent, "status"> &
  AgentStatus & {
    /** The agent whose chat is shown. */
    selected: boolean;
    ready: boolean;
    /** Where focus goes once the agent is deleted, hidden or archived. */
    returnFocus: RefObject<HTMLElement | null>;
    onSelectAgent: (agentId: string) => void;
    /** Resolves the changed agent, or the catalogue key of why not. */
    onUpdateAgent: (
      agentId: string,
      change: AgentChange,
    ) => Promise<Agent | MessageKey>;
    /** Resolves null once the agent is gone, or the catalogue key of why not. */
    onDeleteAgent: (agentId: string) => Promise<MessageKey | null>;
    /** Resolves null once the agent's chat is empty again, or the catalogue key of why not. */
    onResetChat: (agentId: string) => Promise<MessageKey | null>;
    /** Opens the agent's details on a tab. */
    onOpenAgentMenu: (
      agentId: string,
      tab: AgentMenuTab,
      from?: HTMLElement | null,
    ) => void;
  };

type Asking = "archive" | "reset" | "delete" | null;

// An agent's row, one design for every state, on the shared list row: Grok Bot's two lines
// (avatar, name and time; last message), with Slack's marks around them. After the name the
// primary agent's star or the pin, then the live marks as Slack's status emoji and huddle
// headphones: the error mark while failed, the turning ring while a turn runs, the layers icon
// and the count while background work runs. At the end of the second line one count badge for
// what waits on the member (`waitingIn`), as Slack's mention badge. Unread: the name bold and the
// preview in full ink. A request takes the second line while it waits. The tooltip keeps the
// message even then. Its menu (`AgentItems`)
// opens from its ⋯, and from right-click or Shift+F10 on the row. Memoized, on the row's parts one
// by one: a change to another agent's threads leaves it alone.
export const AgentRow = memo(function AgentRow({
  agent,
  chat,
  waiting,
  signIns,
  approvals,
  questions,
  failed,
  working,
  runningTasks,
  selected,
  ready,
  returnFocus,
  ...props
}: AgentRowProps) {
  const actions = useRef<HTMLButtonElement>(null);
  const { setAsking, quick, dialogs, alert } = useAgentActions({
    agent,
    onChange: (update) => props.onUpdateAgent(agent.id, update),
    onResetChat: () => props.onResetChat(agent.id),
    onDelete: () => props.onDeleteAgent(agent.id),
    returnFocus,
    trigger: actions,
  });
  const row = useRef<HTMLButtonElement>(null);
  // Hidden, archived or deleted, the agent leaves the list, here or in another window: focus on
  // its row goes to `returnFocus` as it goes (`focus.ts`).
  const handOn = useHandOnFocus(() => returnFocus.current);
  // The details a menu opened give focus back to where it was opened from as they close: the
  // row for its right-click menu, the ⋯ button for its own.
  const menuFrom = (from: RefObject<HTMLElement | null>) => (
    <AgentItems
      agent={agent}
      ready={ready}
      onQuick={quick}
      onAsk={setAsking}
      onOpenTab={(tab) => props.onOpenAgentMenu(agent.id, tab, from.current)}
    />
  );
  const time = chat?.lastMessage
    ? timeOf(chat.lastActivityAt, Date.now())
    : null;
  const name = agent.name;
  const preview = waiting ? (
    <span className="font-medium text-waiting">{t("threads.waiting")}</span>
  ) : (
    previewOf(chat, agent)
  );
  const status = {
    unread: agent.unread,
    waiting,
    signIns,
    approvals,
    questions,
    failed,
    working,
    runningTasks,
  };
  // Hidden and archived agents' names read quieter than those in the list; their avatars keep
  // full contrast, and the groups' headings say what they are.
  const muted = agent.hidden || agent.archived;
  const described = describeRow(agent, chat, status);
  // The row's tooltip as it was when the pointer came onto it, so it does not change while it
  // shows, and none after a click until the pointer comes back: it would stand over the chat the
  // click opened, its last message changing as the reply streams.
  const [tip, setTip] = useState<string>();

  return (
    <li {...handOn} className="group relative">
      <ContextMenuOn items={menuFrom(row)}>
        <button
          ref={row}
          type="button"
          title={tip}
          onPointerEnter={() => setTip(described.join("\n"))}
          onPointerLeave={() => setTip(undefined)}
          aria-label={described.join(", ")}
          aria-current={selected ? "page" : undefined}
          onClick={() => {
            setTip(undefined);
            props.onSelectAgent(agent.id);
          }}
          className={listRowFrame(selected)}
        >
          <ListRow
            avatar={<Avatar name={name} color={agent.color} kind="agent" />}
            name={name}
            nameClass={muted && !selected && !agent.unread ? "text-fg-2" : ""}
            unread={agent.unread > 0}
            marks={
              <>
                {agent.primary ? (
                  <Mark>
                    <StarIcon />
                  </Mark>
                ) : (
                  agent.pinned && (
                    <Mark>
                      <PinIcon />
                    </Mark>
                  )
                )}
                <LiveMarks status={status} />
              </>
            }
            // The row's menu button takes the time's place while it shows.
            trailing={
              <span className="block min-w-5 group-focus-within:invisible group-hover:invisible group-has-[[aria-expanded=true]]:invisible">
                {time}
              </span>
            }
            preview={preview}
            badge={
              badgeOf(status) > 0 && (
                <CountBadge count={badgeOf(status)} waiting={waiting > 0} />
              )
            }
          />
        </button>
      </ContextMenuOn>
      <DropdownOn
        items={menuFrom(actions)}
        trigger={
          <IconButton
            ref={actions}
            label={t("agent.actions", { name: agent.name })}
            className="absolute end-0 top-0 opacity-0 focus-visible:-outline-offset-2 focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100"
          >
            <MoreIcon />
          </IconButton>
        }
      />
      {alert}
      {dialogs}
    </li>
  );
});

/**
 * A row in words, for its tooltip and accessible name, and the collapsed list's tile: the name, its
 * marks and statuses (the badge's count apart again), unread, the time and the whole preview.
 */
export function describeRow(
  agent: Agent,
  chat: Thread | null,
  status: AgentStatus,
): string[] {
  return [
    agent.name,
    agent.primary && t("agent.primary"),
    agent.pinned && !agent.primary && t("agent.pinned"),
    ...statusWords(status),
    agent.unread > 0 && t("agent.unread"),
    chat?.lastMessage ? timeOf(chat.lastActivityAt, Date.now()) : null,
    previewOf(chat),
  ].filter((each): each is string => typeof each === "string" && each !== "");
}

// A 12 px mark after the name: the primary star or the pin, named for screen readers by the row.
function Mark({ children }: { children: ReactNode }) {
  return (
    <span aria-hidden="true" className="flex-none text-fg-3 [&>svg]:size-3">
      {children}
    </span>
  );
}

/**
 * An agent's live marks after its name, as Slack's status emoji and huddle headphones, each
 * kind in its own place: the error mark while failed, the turning ring while a turn runs, the layers
 * icon and the count while background work runs; a thread's row shows its own the same way. Named
 * for screen readers by the row.
 */
export function LiveMarks({
  status,
}: {
  status: Pick<AgentStatus, "failed" | "working" | "runningTasks">;
}) {
  return (
    <>
      {status.failed && (
        <span aria-hidden="true" className="flex flex-none [&>svg]:size-3">
          <ErrorIcon />
        </span>
      )}
      {status.working && (
        <span aria-hidden="true" className="flex flex-none text-fg-2">
          <Spinner small />
        </span>
      )}
      {status.runningTasks > 0 && (
        <span
          aria-hidden="true"
          className="flex flex-none items-center gap-1 text-fg-2 text-small tabular-nums [&>svg]:size-3"
        >
          <BackgroundIcon />
          {status.runningTasks}
        </span>
      )}
    </>
  );
}

/**
 * A row's last message, which the host keeps as plain text: the member's after You:, or that
 * there is none yet; nothing while the window has not loaded the agent's chat (null), which is not
 * a chat without messages. Only the agent's row adds a status to the preview. A stopped
 * turn can leave a reply too, so keep “Done” only where the reply itself says it.
 */
export function previewOf(chat: Thread | null, agent?: Agent): string {
  if (chat === null) return "";
  const last = chat.lastMessage;
  if (!last) return t("agent.noMessages");
  if (agent && chat.activeTurnId)
    return last.author === "member"
      ? t("agent.workingPreview", {
          text: t("agent.lastFromYou", { text: last.text }),
        })
      : t("agent.working");
  if (last.author === "member")
    return t("agent.lastFromYou", { text: last.text });
  if (!agent || agent.failed) return last.text;
  const summary = /^Done[.:] (.+)$/.exec(last.text)?.[1];
  if (agent.unread)
    return t("agent.newResultPreview", { text: summary ?? last.text });
  return summary ? t("agent.donePreview", { text: summary }) : last.text;
}

/**
 * What the agent's menu does, wherever it opens (its row's ⋯ and right-click, its strip tile's
 * right-click, its chat's More): a change without a dialog says why it failed in `alert`, until the
 * next one, and Archive, Reset chat and Delete ask first in `dialogs`. Focus goes back to `trigger`
 * after a dialog, and to `returnFocus` once the agent is hidden or archived; once it is deleted to
 * `afterDelete`, else `returnFocus`, and once its chat is reset to `afterReset`, else `trigger`. In
 * the chat's header `returnFocus` is More, which stays, and Delete and Reset chat, which replace
 * the chat, go to its heading and message box.
 */
export function useAgentActions({
  agent,
  onChange,
  onResetChat,
  onDelete,
  returnFocus,
  trigger,
  afterReset,
  afterDelete = () => returnFocus.current,
}: {
  agent: Agent;
  /** Resolves the changed agent, or the catalogue key of why not. */
  onChange: (update: AgentChange) => Promise<Agent | MessageKey>;
  /** Resolves null once the agent's chat is empty again, or the catalogue key of why not. */
  onResetChat: () => Promise<MessageKey | null>;
  /** Resolves null once the agent is gone, or the catalogue key of why not. */
  onDelete: () => Promise<MessageKey | null>;
  returnFocus: RefObject<HTMLElement | null>;
  trigger: RefObject<HTMLElement | null>;
  afterReset?: () => HTMLElement | null;
  afterDelete?: () => HTMLElement | null;
}) {
  const [asking, setAsking] = useState<Asking>(null);
  const [error, setError] = useState<MessageKey | null>(null);
  async function change(update: AgentChange): Promise<MessageKey | null> {
    const changed = await onChange(update);
    return typeof changed === "string" ? changed : null;
  }
  // Hidden, the agent leaves the list: its row hands focus on as it goes.
  async function quick(update: AgentChange) {
    setError(await change(update));
  }
  const { name } = agent;
  const alert = error && (
    <p role="alert" className="flex items-start gap-1.5 px-2 pb-1 text-small">
      <ErrorIcon />
      <span className="min-w-0 flex-1">{t(error)}</span>
      <button
        type="button"
        onClick={() => setError(null)}
        className="control flex-none rounded-md px-1 font-medium hover:bg-hover"
      >
        {t("agent.dismiss")}
      </button>
    </p>
  );
  const dialogs = (
    <>
      <ConfirmDialog
        open={asking === "archive"}
        onOpenChange={(open) => setAsking(open ? "archive" : null)}
        title={t("agent.archiveTitle", { name })}
        description={t("agent.archiveDescription")}
        confirm="agent.archiveConfirm"
        working="dialog.archiving"
        onConfirm={() => change({ archived: true })}
        returnFocus={trigger}
        afterConfirm={() => returnFocus.current}
      />
      <ConfirmDialog
        open={asking === "reset"}
        onOpenChange={(open) => setAsking(open ? "reset" : null)}
        title={t("agent.resetTitle", { name })}
        description={t("agent.resetDescription")}
        confirm="agent.resetConfirm"
        working="dialog.resetting"
        danger
        onConfirm={onResetChat}
        returnFocus={trigger}
        afterConfirm={afterReset}
      />
      <ConfirmDialog
        open={asking === "delete"}
        onOpenChange={(open) => setAsking(open ? "delete" : null)}
        title={t("agent.deleteTitle", { name })}
        description={t("agent.deleteDescription")}
        confirm="agent.deleteConfirm"
        working="dialog.deleting"
        danger
        onConfirm={onDelete}
        returnFocus={trigger}
        afterConfirm={afterDelete}
      />
    </>
  );
  return {
    setAsking,
    quick: (update: AgentChange) => void quick(update),
    dialogs,
    alert,
  };
}

/** The agent's details, each a tab of its dialog, in every menu of the agent. */
const detailItems: { tab: AgentMenuTab; label: MessageKey; icon: ReactNode }[] =
  [
    { tab: "settings", label: "header.settings", icon: <SlidersIcon /> },
    { tab: "routines", label: "header.routines", icon: <RoutineIcon /> },
    {
      tab: "connections",
      label: "header.connections",
      icon: <ConnectionIcon />,
    },
    { tab: "memory", label: "header.memory", icon: <MemoryIcon /> },
    { tab: "skills", label: "header.skills", icon: <SkillIcon /> },
  ];

// The agent's menu, one menu per object with the same items in the same order everywhere, so a
// member who learns one knows them all: its row's ⋯ and right-click, its strip tile's right-click,
// and its chat's More. It leads with the details' tabs (Agent settings…, Routines…, Connections…,
// Memory…, Skills…), then the everyday actions (Pin or Unpin, Mark as unread or read, Make primary
// agent, Hide from list or Show in list), then its lifecycle: Archive agent…, then Reset chat… and
// Delete agent…, which cannot be undone, last in red; an archived agent's Restore agent and Delete
// agent…. The primary agent has no Pin or Make primary agent, and Hide, Archive and Delete wait,
// with "Make another agent primary first." under Hide, which each names for screen readers so the
// reason is reachable by keyboard, placed as Claude Code and ChatGPT place it; while the host is
// away every command waits, the reason at the top.
export function AgentItems({
  agent,
  ready,
  onQuick,
  onAsk,
  onOpenTab,
}: {
  agent: Agent;
  ready: boolean;
  /** A change without a dialog. */
  onQuick: (update: AgentChange) => void;
  /** Asks before Archive, Reset chat or Delete. */
  onAsk: (what: Exclude<Asking, null>) => void;
  onOpenTab: (tab: AgentMenuTab) => void;
}) {
  const reason = useId();
  const away = !ready;
  const held = away || agent.primary;
  const tabs = detailItems.map((each) => (
    <MenuItem key={each.tab} onSelect={() => onOpenTab(each.tab)}>
      {each.icon}
      {t(each.label)}
    </MenuItem>
  ));
  const remove = (
    <MenuItem
      danger
      waits={held}
      reason={reason}
      onSelect={() => onAsk("delete")}
    >
      <TrashIcon />
      {t("agent.delete")}
    </MenuItem>
  );
  return (
    <>
      {away && <MenuReason id={reason}>{t("agent.unavailable")}</MenuReason>}
      {!agent.archived && (
        <>
          {tabs}
          <MenuSeparator />
        </>
      )}
      {agent.archived ? (
        <>
          <MenuItem
            waits={away}
            reason={reason}
            onSelect={() => onQuick({ archived: false })}
          >
            <RestoreIcon />
            {t("agent.restore")}
          </MenuItem>
          <MenuSeparator />
          {remove}
        </>
      ) : (
        <>
          {!agent.primary && (
            <MenuItem
              waits={away}
              reason={reason}
              onSelect={() => onQuick({ pinned: !agent.pinned })}
            >
              <PinIcon />
              {t(agent.pinned ? "agent.unpin" : "agent.pin")}
            </MenuItem>
          )}
          <MenuItem
            waits={away}
            reason={reason}
            onSelect={() => onQuick({ unread: agent.unread === 0 })}
          >
            <span className="grid size-4 flex-none place-items-center">
              <span className="size-2 rounded-full bg-current" />
            </span>
            {t(agent.unread > 0 ? "agent.markRead" : "agent.markUnread")}
          </MenuItem>
          {!agent.primary && (
            <MenuItem
              waits={away}
              reason={reason}
              onSelect={() => onQuick({ primary: true })}
            >
              <StarIcon />
              {t("agent.makePrimary")}
            </MenuItem>
          )}
          {agent.hidden ? (
            <MenuItem
              waits={away}
              reason={reason}
              onSelect={() => onQuick({ hidden: false })}
            >
              <EyeIcon />
              {t("agent.unhide")}
            </MenuItem>
          ) : (
            <MenuItem
              waits={held}
              reason={reason}
              onSelect={() => onQuick({ hidden: true })}
            >
              <HideIcon />
              {t("agent.hide")}
            </MenuItem>
          )}
          {ready && agent.primary && (
            <MenuReason id={reason}>{t("agent.primaryFirst")}</MenuReason>
          )}
          <MenuSeparator />
          <MenuItem
            waits={held}
            reason={reason}
            onSelect={() => onAsk("archive")}
          >
            <ArchiveIcon />
            {t("agent.archive")}
          </MenuItem>
          <MenuItem
            danger
            waits={away}
            reason={reason}
            onSelect={() => onAsk("reset")}
          >
            <EraserIcon />
            {t("agent.reset")}
          </MenuItem>
          {remove}
        </>
      )}
    </>
  );
}
