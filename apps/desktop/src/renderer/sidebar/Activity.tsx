import {
  type Activity,
  type Agent,
  PAUSE_AFTER_FAILURES,
} from "@yourterms/protocol";
import { type ReactNode, useRef, useState } from "react";
import { AgentLabel, Avatar } from "../Avatar.tsx";
import { timeOf } from "../agents.ts";
import { settledBy } from "../chat/RequestCard.tsx";
import {
  keepFocusedInView,
  useHandOnFocus,
  useShowMoreFocus,
} from "../focus.ts";
import {
  BackgroundIcon,
  ConnectionIcon,
  QuestionIcon,
  RoutineIcon,
  ThreadIcon,
} from "../icons.tsx";
import { ListRow, rowFill } from "../ListRow.tsx";
import { type MessageKey, t } from "../messages.ts";
import type { ActivityState } from "../runner/activity.ts";

export type ActivityProps = {
  activity: ActivityState;
  /** The host's agents, whose rows show; null until the host has listed them. */
  agents: Agent[] | null;
  /**
   * Opens the row's chat at what it names, or its thread in the pane beside the chat; a sign-in's
   * or a run's, the agent's details.
   */
  onOpen: (row: Activity) => void;
  /**
   * The one action that settles the row's cause (`actionOf`): Reconnect, or Pause; resolves why it
   * did not happen, which shows under the row, or null.
   */
  onAction: (row: Activity, action: RowAction) => Promise<MessageKey | null>;
  /** The next page, or the first again after it failed. */
  onMore: () => void;
};

/** How a task ended, after its title. */
const ended: Partial<Record<NonNullable<Activity["status"]>, MessageKey>> = {
  failed: "activity.taskFailed",
  stopped: "activity.taskStopped",
  interrupted: "activity.taskInterrupted",
  lost: "activity.taskLost",
};

/** The action a row may carry, which settles its cause. */
export type RowAction = "reconnect" | "pause";

/**
 * The row's action: Reconnect on a sign-in still needed, Pause on a routine's run from its third
 * failure in a row; none otherwise, the row being a link.
 */
export function actionOf(row: Activity): RowAction | null {
  if (row.kind === "signIn" && row.status === null) return "reconnect";
  if (
    row.routine &&
    row.routine.inRow >= PAUSE_AFTER_FAILURES &&
    !row.routine.inactive
  )
    return "pause";
  return null;
}

/** A routine's current state or how a card was settled, on a line of its own. */
function settledOf(row: Activity): MessageKey | null {
  if (row.routine?.inactive === "deleted") return "activity.routineDeleted";
  if (row.routine?.inactive === "paused") return "activity.paused";
  switch (row.status) {
    case "answered":
      return row.kind === "signIn" ? "request.connected" : "request.answered";
    case "closed":
      if (row.kind === "signIn") return "activity.connectionRemoved";
      return row.kind === "connect" ? "request.declined" : "request.skipped";
    case "withdrawn":
      return "request.withdrawn";
    default:
      return null;
  }
}

/** What the agent did, in the chat's own words. */
const whatOf: Record<Activity["kind"], MessageKey> = {
  reply: "activity.reply",
  question: "activity.question",
  connect: "activity.connect",
  signIn: "activity.signIn",
  task: "activity.task",
  run: "activity.run",
};

/**
 * A row's words: what the agent did, for its top line, in the words the chat shows for it, past
 * events that stay true once a card is settled, the sender being named once under it; for a
 * row in a thread, the thread by its title; its text, a task's with how it ended; and how
 * a card was settled, which the row shows on its own line, so a long question never cuts it.
 */
export function activityLines(row: Activity): {
  what: string;
  inThread: string | null;
  text: string;
  settled: string | null;
} {
  const end = row.status === null ? undefined : ended[row.status];
  const settled = settledOf(row);
  return {
    what:
      row.routine !== undefined
        ? row.routine.name
        : row.questions === undefined
          ? t(whatOf[row.kind])
          : t("activity.questions", { n: String(row.questions) }),
    inThread:
      row.thread === null
        ? null
        : t("activity.inThread", { title: row.thread }),
    text: end === undefined ? row.text : `${row.text} · ${t(end)}`,
    settled: settled && settledBy(t(settled), row.by),
  };
}

/**
 * Which conversations to read as they come into view, and which count as opened after: one
 * the member has open (`shown`) is read once it is `visible` (a thread pane once its header is in),
 * and stays opened while it stays open, also while a reconnect takes it out of view, so the rows a
 * reconnect brought to it stay unread until the member opens it again.
 */
export function openedNow(
  opened: string[],
  shown: string[],
  visible: string[],
): { read: string[]; opened: string[] } {
  return {
    read: visible.filter((id) => !opened.includes(id)),
    opened: shown.filter((id) => visible.includes(id) || opened.includes(id)),
  };
}

// Each kind's line icon, the one the transcript shows for it, outline and in the quietest colour,
// so no kind shouts.
const icons: Record<Activity["kind"], () => ReactNode> = {
  reply: ThreadIcon,
  question: QuestionIcon,
  connect: ConnectionIcon,
  signIn: ConnectionIcon,
  task: BackgroundIcon,
  run: RoutineIcon,
};

// A change in another window can remove this action too. Remember its row
// while the button is still in the list and move focus only as it leaves.
function ActivityAction({
  action,
  onClick,
}: {
  action: RowAction;
  onClick: () => void;
}) {
  const row = useRef<HTMLButtonElement>(null);
  const handOn = useHandOnFocus(() => row.current);
  return (
    <button
      type="button"
      {...handOn}
      onFocus={(event) => {
        handOn.onFocus(event);
        row.current =
          event.currentTarget.closest("li")?.querySelector("button") ?? null;
      }}
      onClick={onClick}
      className="control mb-2 ms-12 rounded-lg border border-line-strong px-2 py-0.5 font-medium text-small hover:bg-hover"
    >
      {t(action === "reconnect" ? "activity.reconnect" : "activity.pause")}
    </button>
  );
}

// The Activity tab, as Slack's Activity: what happened in the agents' threads that the member
// would otherwise miss, newest first, unread (in bold, with a dot) until its conversation is
// opened or its card settled; a row is a record and stays once its card is handled, adding how. A
// row opens its chat at the reply, card or work it names, or its thread in the pane beside the chat
// there, where it is highlighted, and stays selected. A row in a thread names the message the
// thread hangs on. No filters. Mark all as read, and earlier rows a page at a time.
export function ActivityList({
  activity,
  agents,
  onOpen,
  onAction,
  onMore,
  openedRow,
}: ActivityProps & { openedRow: number | null }) {
  const { rows, loaded, error, next, loadingMore } = activity;
  const list = useRef<HTMLUListElement>(null);
  const empty = useRef<HTMLParagraphElement>(null);
  const moreFocus = useShowMoreFocus(list, empty);
  // An error belongs to the action that failed. A change to the row can retire it.
  const [failed, setFailed] = useState<{
    row: Activity;
    error: MessageKey;
  } | null>(null);
  // Earlier rows stay a page away while the cursor has more, also when none of those held shows.
  // Try again keeps the same button and focus until the page arrives.
  const more = (error || next !== null) && (
    <p
      ref={error ? keepFocusedInView : undefined}
      role={error ? "alert" : undefined}
      className={error ? "grid gap-1 px-2 py-3 text-fg-2" : undefined}
    >
      {error && t(error)}
      <button
        key={next}
        {...moreFocus}
        type="button"
        aria-disabled={loadingMore}
        onClick={onMore}
        className={
          error
            ? "link justify-self-start"
            : "control mt-1 h-8 w-full rounded-row px-2 text-start font-medium text-fg-2 text-ui hover:bg-hover hover:text-fg focus-visible:-outline-offset-2"
        }
      >
        {t(error ? "runner.tryAgain" : "activity.more")}
      </button>
    </p>
  );
  // The rows show by their agents, so the list loads until both have come.
  if (!loaded || agents === null) {
    if (error) return more;
    return <p className="px-2 py-3 text-fg-2">{t("activity.loading")}</p>;
  }
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const shown = rows.filter((row) => byId.has(row.agentId));
  if (shown.length === 0)
    return (
      <>
        {next === null && (
          <p ref={empty} tabIndex={-1} className="px-2 py-3 text-fg-2">
            {t("activity.empty")}
          </p>
        )}
        {more}
      </>
    );
  return (
    <>
      <ul ref={list} tabIndex={-1} className="grid grid-cols-1">
        {shown.map((row) => {
          const agent = byId.get(row.agentId) as Agent;
          const lines = activityLines(row);
          const time = timeOf(row.at, Date.now());
          const Icon = icons[row.kind];
          const action = actionOf(row);
          const whole = [
            lines.what,
            time,
            agent.name,
            lines.inThread,
            lines.text,
            lines.settled,
            row.read ? null : t("agent.unread"),
          ]
            .filter((part) => part !== null)
            .join("\n");
          return (
            <li
              key={row.id}
              // A 1 px rule between rows, as Slack's: hidden beside a row pointed at or
              // selected, so a fill never sits on a rule.
              className="border-line not-first:border-t has-[>button:hover,>button[aria-current]]:border-transparent [&:has(>button:hover,>button[aria-current])+li]:border-transparent"
            >
              <button
                type="button"
                title={whole}
                aria-label={whole.replaceAll("\n", ", ")}
                aria-current={row.id === openedRow ? "true" : undefined}
                onClick={() => onOpen(row)}
                className={`grid w-full gap-2 rounded-row px-2 py-3 text-start focus-visible:-outline-offset-2 ${rowFill(row.id === openedRow)}`}
              >
                <span
                  className={`flex min-w-0 items-center gap-1 text-small ${row.read ? "text-fg-2" : "font-semibold text-fg"}`}
                >
                  <span className="flex-none text-fg-3">
                    <Icon />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{lines.what}</span>
                  <span className="flex-none font-normal text-fg-3 tabular-nums">
                    {time}
                  </span>
                  <span
                    className={`size-2 flex-none rounded-full ${row.read ? "" : "bg-waiting"}`}
                  />
                </span>
                <ListRow
                  avatar={
                    <Avatar
                      name={agent.name}
                      color={agent.color}
                      kind="agent"
                    />
                  }
                  name={agent.name}
                  marks={<AgentLabel />}
                  preview={lines.inThread ?? ""}
                  unread={false}
                  text={lines.text}
                  outcome={
                    lines.settled && (
                      <span className="text-fg-2 text-small">
                        {lines.settled}
                      </span>
                    )
                  }
                />
              </button>
              {action !== null && (
                <ActivityAction
                  action={action}
                  onClick={async () => {
                    setFailed(null);
                    const why = await onAction(row, action);
                    if (why !== null) setFailed({ row, error: why });
                  }}
                />
              )}
              {failed?.row === row && (
                <p role="alert" className="mb-2 ms-12 text-fg-2 text-small">
                  {t(failed.error)}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {more}
    </>
  );
}
