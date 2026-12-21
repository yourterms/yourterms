// The conversation's header: the chat's, with the agent's name and its tabs, or the thread pane's.

import {
  type KeyboardEvent,
  type RefObject,
  useId,
  useRef,
  useState,
} from "react";
import { AgentLabel } from "../Avatar.tsx";
import { IconButton } from "../IconButton.tsx";
import {
  BackgroundIcon,
  ChevronDownIcon,
  CloseIcon,
  MoreIcon,
  MsgIcon,
  PencilIcon,
  SearchIcon,
  ThreadIcon,
  TrashIcon,
} from "../icons.tsx";
import { CountBadge } from "../ListRow.tsx";
import {
  ContextMenuOn,
  DropdownOn,
  MenuItem,
  MenuReason,
} from "../MenuParts.tsx";
import { type MessageKey, t } from "../messages.ts";
import { AgentItems, useAgentActions } from "../sidebar/AgentRow.tsx";
import { ConfirmDialog } from "../sidebar/ConfirmDialog.tsx";
import type { ChatPaneProps, ThreadPane } from "./ChatPane.tsx";
import { Count } from "./Tasks.tsx";
import { RenameDialog } from "./Threads.tsx";
import { ToField } from "./ToField.tsx";
import type { ThreadsMark } from "./waiting.ts";

// The chat's header, as a Slack channel's: the agent's name as a button with its
// Agent label and a chevron, which opens the agent's details, and at the
// trailing end Search chat and threads and the More menu. While New message is open, New message
// and its To: field take the header's place, as Slack's and Grok Bot's do. The thread pane has its
// own.
export function Header(props: ChatPaneProps & { onFind: () => void }) {
  if (props.pane) return <PaneHeader {...props} pane={props.pane} />;
  if (props.newMessage)
    return (
      <header className="border-line border-b">
        <ToField {...props.newMessage} />
      </header>
    );
  const { agent } = props.agent;
  return (
    <header className="relative flex h-12 flex-none items-center gap-1 ps-3 pe-2 @max-[280px]:gap-0 @max-[280px]:px-1 [@media(max-height:420px)]:h-8">
      {/* The name's button spans the label and the chevron too, so the heading holds
          the name alone, and its hover and press fills cover them all. In the narrowest
          pane, the two spans give way to the name. */}
      <div className="relative flex h-8 min-w-0 items-center gap-2 rounded-lg px-1 has-[button:focus-visible]:focus-ring has-[button:hover:not(:active)]:bg-hover has-[button:active]:bg-press @max-[280px]:[&>span]:hidden">
        <h1 ref={props.headingRef} tabIndex={-1} className="min-w-0">
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={(event) =>
              props.agent.onOpenMenu("settings", event.currentTarget)
            }
            className="flex max-w-full items-center outline-none after:absolute after:inset-0 after:rounded-lg"
          >
            <span className="title truncate">{agent.name}</span>
          </button>
        </h1>
        <AgentLabel />
        <span className="flex-none text-fg-2">
          <ChevronDownIcon />
        </span>
      </div>
      <span className="ms-auto" />
      {props.threads && !agent.archived && (
        <IconButton
          label={t("thread.newThread")}
          side="bottom"
          onClick={() => props.threads?.onNew()}
        >
          <ThreadIcon />
        </IconButton>
      )}
      <IconButton label={t("find.open")} side="bottom" onClick={props.onFind}>
        <SearchIcon />
      </IconButton>
      <MoreMenu {...props} />
    </header>
  );
}

// The header's More menu (⋮), as Slack's three dots beside a channel's name: the agent's menu
// (`AgentItems`), the same as on its row, led by Agent settings…, Connections…, Memory… and
// Skills…, each opening that tab of the agent's details.
function MoreMenu(props: ChatPaneProps) {
  const {
    agent,
    onOpenMenu,
    onUpdateAgent,
    onResetChat,
    onDeleteAgent,
    afterReset,
    afterDelete,
  } = props.agent;
  const trigger = useRef<HTMLButtonElement>(null);
  const { setAsking, quick, dialogs, alert } = useAgentActions({
    agent,
    onChange: onUpdateAgent,
    onResetChat,
    onDelete: onDeleteAgent,
    returnFocus: trigger,
    trigger,
    afterReset,
    afterDelete,
  });
  return (
    <>
      <DropdownOn
        trigger={
          <IconButton ref={trigger} label={t("header.more")} side="bottom">
            <MoreIcon />
          </IconButton>
        }
        items={
          <AgentItems
            agent={agent}
            ready={props.connection === "ready"}
            onQuick={quick}
            onAsk={setAsking}
            onOpenTab={(tab) => onOpenMenu(tab, trigger.current)}
          />
        }
      />
      {alert && (
        <div className="absolute end-3 top-11 z-10 max-w-80 rounded-xl border border-line-strong bg-card pt-1 shadow-lg">
          {alert}
        </div>
      )}
      {dialogs}
    </>
  );
}

/** The chat's tabs. */
export type ChatTab = "messages" | "threads" | "background";

const chatTabs: { id: ChatTab; label: MessageKey; Icon: typeof MsgIcon }[] = [
  { id: "messages", label: "tabs.messages", Icon: MsgIcon },
  { id: "threads", label: "threads.title", Icon: ThreadIcon },
  { id: "background", label: "background.title", Icon: BackgroundIcon },
];

// The tabs under the chat's name, as a Slack channel's and GitHub's: Messages, Threads and
// Background work, always all three, each page with its empty state, so none comes and goes;
// a thread's are Messages and Background work.
// Messages has the needs-you count badge while the chat's own cards wait in its request box, so one
// asked while another tab shows is not missed; Threads has the badge with how many threads wait on
// the member, else a dot while one runs background work (waiting is a count, never an
// alert); Background work has the grey count of running work, so a badge means "for you" and a
// grey number "running". ← and → move between them and
// choose them, Home and End go to the ends. Each tab has one name in the chat and the thread pane.
export function ChatTabs({
  id,
  tabs,
  tab,
  onTab,
  threadsTab,
  threadsMark,
  messagesMark,
  running,
}: {
  /** The panels' prefix: each tab controls `${id}-${tab}`. */
  id: string;
  /** Which tabs show: a chat's three, or a thread's Messages and Background work. */
  tabs: ChatTab[];
  tab: ChatTab;
  onTab: (tab: ChatTab) => void;
  /** The Threads tab, which its page gives focus to. */
  threadsTab: RefObject<HTMLButtonElement | null>;
  threadsMark: ThreadsMark | null;
  /** How many of the chat's own cards wait on the member, in its request box under Messages. */
  messagesMark: number;
  running: number;
}) {
  const list = useRef<HTMLDivElement>(null);
  const shown = chatTabs.filter((each) => tabs.includes(each.id));
  function onKeyDown(event: KeyboardEvent) {
    const index = shown.findIndex((each) => each.id === tab);
    const to = {
      ArrowRight: index + 1,
      ArrowLeft: index - 1,
      Home: 0,
      End: shown.length - 1,
    }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = shown[(to + shown.length) % shown.length];
    if (!next) return;
    onTab(next.id);
    list.current
      ?.querySelector<HTMLElement>(`[data-tab="${next.id}"]`)
      ?.focus();
  }
  return (
    <div
      ref={list}
      role="tablist"
      aria-label={t("tabs.label")}
      onKeyDown={onKeyDown}
      className="flex h-8 flex-none items-start gap-2 border-line border-b px-2 @max-[381px]:gap-0"
    >
      {shown.map((each) => (
        <button
          key={each.id}
          ref={each.id === "threads" ? threadsTab : undefined}
          type="button"
          role="tab"
          id={`${id}-tab-${each.id}`}
          aria-controls={`${id}-${each.id}`}
          data-tab={each.id}
          aria-selected={each.id === tab}
          tabIndex={each.id === tab ? 0 : -1}
          onClick={() => onTab(each.id)}
          className="group/tab relative flex h-[26px] min-w-0 items-center gap-2 rounded-lg px-2 font-medium text-fg-2 text-ui hover:bg-hover hover:text-fg aria-selected:font-semibold aria-selected:text-fg @max-[381px]:gap-1 @max-[381px]:px-1 @max-[335px]:[&>svg]:hidden"
        >
          <each.Icon />
          <span className="truncate">{t(each.label)}</span>
          {each.id === "messages" && messagesMark > 0 && (
            <>
              <span className="sr-only">{t("threads.waiting")}</span>
              <CountBadge count={messagesMark} />
            </>
          )}
          {each.id === "threads" && threadsMark && (
            <ThreadsTabMark mark={threadsMark} />
          )}
          {each.id === "background" && running > 0 && <Count n={running} />}
          <span className="absolute inset-x-2 -bottom-1.5 hidden h-0.5 rounded-full bg-cue group-aria-selected/tab:block @max-[381px]:inset-x-1 forced-colors:bg-[Highlight] forced-colors:forced-color-adjust-none" />
        </button>
      ))}
    </div>
  );
}

// Threads' mark: the count badge of the threads waiting on the member, else a dot while one runs
// background work.
function ThreadsTabMark({ mark }: { mark: ThreadsMark }) {
  if (mark.waiting > 0)
    return (
      <>
        <span className="sr-only">{t("threads.waiting")}</span>
        <CountBadge count={mark.waiting} />
      </>
    );
  if (!mark.background) return null;
  return (
    <>
      <span className="size-2 rounded-full bg-fg" />
      <span className="sr-only">{t("agent.background")}</span>
    </>
  );
}

// The thread pane's header: the thread's title, Thread before it exists, and the agent's
// name, its menu with Rename thread… and Delete thread (from its ⋯, and right-click or Shift+F10
// on the header), which asks first and says what it leaves behind, and Close.
function PaneHeader(props: ChatPaneProps & { pane: ThreadPane }) {
  const { pane } = props;
  const [asking, setAsking] = useState<"rename" | "delete" | null>(null);
  const actions = useRef<HTMLButtonElement>(null);
  const reason = useId();
  const away = props.connection !== "ready";
  const items = (
    <>
      {away && <MenuReason id={reason}>{t("agent.unavailable")}</MenuReason>}
      {pane.onRename && (
        <MenuItem
          waits={away}
          reason={reason}
          onSelect={() => setAsking("rename")}
        >
          <PencilIcon />
          {t("thread.rename")}
        </MenuItem>
      )}
      <MenuItem
        danger
        waits={away}
        reason={reason}
        onSelect={() => setAsking("delete")}
      >
        <TrashIcon />
        {t("thread.delete")}
      </MenuItem>
    </>
  );
  const header = (
    <header className="flex h-12 flex-none items-center gap-2 ps-4 pe-2">
      <div className="min-w-0 flex-1">
        <h1 ref={props.headingRef} tabIndex={-1} className="title truncate">
          {props.thread?.title ??
            t(pane.onDelete ? "thread.title" : "thread.newThread")}
        </h1>
        <p className="flex min-w-0 items-center gap-2 text-fg-3 text-small">
          <span className="truncate">{props.agent.agent.name}</span>
          <AgentLabel />
        </p>
      </div>
      {pane.onDelete && (
        <DropdownOn
          trigger={
            <IconButton ref={actions} label={t("thread.actions")} side="bottom">
              <MoreIcon />
            </IconButton>
          }
          items={items}
        />
      )}
      <IconButton
        label={t("thread.close")}
        side="bottom"
        onClick={pane.onClose}
      >
        <CloseIcon />
      </IconButton>
      {pane.onRename && props.thread && (
        <RenameDialog
          open={asking === "rename"}
          onOpenChange={(open) => setAsking(open ? "rename" : null)}
          title={props.thread.title}
          onSave={pane.onRename}
          returnFocus={actions}
        />
      )}
      {pane.onDelete && (
        <ConfirmDialog
          open={asking === "delete"}
          onOpenChange={(open) => setAsking(open ? "delete" : null)}
          title={t("thread.deleteTitle")}
          description={t("thread.deleteDescription")}
          confirm="thread.deleteConfirm"
          working="dialog.deleting"
          danger
          onConfirm={pane.onDelete}
          returnFocus={actions}
          afterConfirm={pane.afterDelete}
        />
      )}
    </header>
  );
  // Right-click or Shift+F10 on the thread's header opens its menu too.
  return pane.onDelete ? (
    <ContextMenuOn items={items}>{header}</ContextMenuOn>
  ) : (
    header
  );
}
