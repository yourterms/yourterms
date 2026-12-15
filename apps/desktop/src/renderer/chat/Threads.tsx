// Threads on the messages of an agent's chat, as Slack shows them: Reply in thread on a message,
// the line under a message that has a thread (its replies, when it last moved, and whether it
// works or needs the member), the mark on a message a thread sent to the chat, and the agent's
// Threads list by recent activity. The thread itself opens in the pane beside the chat
// (ChatPane's `pane`).
import * as Dialog from "@radix-ui/react-dialog";
import {
  type ClientResult,
  MAX_LISTED_THREADS,
  MAX_TITLE_LENGTH,
  type MessageRef,
  plainText,
  type Thread,
  type ThreadParentItem,
  type Turn,
} from "@yourterms/protocol";
import {
  memo,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Avatar } from "../Avatar.tsx";
import { clockOf, timeOf } from "../agents.ts";
import { IconButton } from "../IconButton.tsx";
import {
  ArrowLeftIcon,
  ChevronIcon,
  ConnectionIcon,
  ErrorIcon,
  MoreIcon,
  PencilIcon,
  QuestionIcon,
  Spinner,
  ThreadIcon,
  TrashIcon,
} from "../icons.tsx";
import { CountBadge, ListRow } from "../ListRow.tsx";
import { dialogOverlay, primaryButton, secondaryButton } from "../look.ts";
import {
  ContextMenuOn,
  DropdownOn,
  MenuItem,
  MenuReason,
  MenuSeparator,
} from "../MenuParts.tsx";
import { clearOfToolbar, type Sender, useMemberSender } from "../Message.tsx";
import { type MessageKey, t } from "../messages.ts";
import { LiveMarks, previewOf } from "../sidebar/AgentRow.tsx";
import { ConfirmDialog } from "../sidebar/ConfirmDialog.tsx";
import { useStable } from "../useStable.ts";
import { dayLabel } from "./grouping.ts";
import { Markdown } from "./Markdown.tsx";
import { createPager, type PagerState } from "./pager.ts";
import { askedOf, countCards, settledBy } from "./RequestCard.tsx";
import type { JumpTarget, LoadTurns } from "./useJump.ts";
import {
  replaced,
  type ThreadList,
  tabThreads,
  withHeader,
} from "./waiting.ts";

/** What the chat's turns need to show threads: in a chat only. */
export type TurnThreads = {
  /** The thread on the chat's message `itemId`, if it has one. */
  on: (itemId: string) => Thread | undefined;
  /**
   * Whether a thread hangs on the item `itemId` or the pane is open on it to start one, so a wake's
   * line keeps that item as its anchor (`wakeMarks`).
   */
  taken: (itemId: string) => boolean;
  /** The thread `threadId`, while it exists. */
  get: (threadId: string) => Thread | undefined;
  /** The first line of the message the thread `threadId` hangs on, as plain text, while the chat has it loaded. */
  parentLine: (threadId: string) => string | undefined;
  /** Reply in thread: opens the message's thread in the pane, or a new one on it. */
  onReply: (message: ThreadParentItem) => void;
  /** Opens the thread `threadId` in the pane, from a message it sent to the chat. */
  onOpen: (threadId: string) => void;
};

/**
 * What a thread is doing that its line and the Threads page show: what it needs of the member
 * first, a question to answer, then a connection to review, as Slack's badge, then that it failed
 * until opened, then a reply, then background work, so work in a thread not open can
 * be found and stopped.
 */
function statusOf(
  thread: Thread,
): "question" | "connection" | "failed" | "working" | "background" | null {
  if (thread.openQuestions > 0) return "question";
  if (thread.openCards > 0) return "connection";
  if (thread.failed) return "failed";
  if (thread.activeTurnId !== null) return "working";
  return thread.runningTasks > 0 ? "background" : null;
}

const statusLabel = {
  question: "thread.waitingOnYou",
  connection: "thread.waitingOnYou",
  failed: "thread.failed",
  working: "turn.working",
  background: "agent.background",
} as const;

function Status({
  status,
  agent,
  replies,
}: {
  status: NonNullable<ReturnType<typeof statusOf>>;
  /** The thread's agent, which a first reply still running names. */
  agent: Sender;
  replies: number;
}) {
  return (
    <span className="inline-flex flex-none items-center gap-1.5">
      {status === "question" ? (
        <span className="flex [&>svg]:size-3.5">
          <QuestionIcon />
        </span>
      ) : status === "connection" ? (
        <span className="flex [&>svg]:size-3.5">
          <ConnectionIcon />
        </span>
      ) : status === "failed" ? (
        <span className="flex [&>svg]:size-3">
          <ErrorIcon />
        </span>
      ) : (
        status === "working" && (
          <span className="size-2 flex-none rounded-full bg-fg-2 motion-safe:animate-breathe" />
        )
      )}
      {/* Before its first reply a thread counts none: its agent is replying. */}
      {status === "working" && replies === 0
        ? t("thread.replying", { name: agent.name })
        : t(statusLabel[status])}
    </span>
  );
}

/**
 * How the thread's newest card was settled, on its line once nothing else is to say: the answer as
 * the member gave it and who gave it ("✓ Send it · Answered by Sarah"), or that it was skipped or
 * declined and by whom ("Skipped by Sarah"); nothing while it is open, once the agent withdrew it
 * or before the first card.
 */
export function cardOutcome(card: Thread["card"]): string | null {
  if (card?.status === "answered")
    return card.answer === null
      ? settledBy(t("thread.answered"), card.by)
      : `${t("thread.answeredWith", { answer: card.answer })}${
          card.by === undefined
            ? ""
            : ` · ${settledBy(t("request.answered"), card.by)}`
        }`;
  if (card?.status === "closed")
    return settledBy(
      t(card.kind === "connect" ? "request.declined" : "request.skipped"),
      card.by,
    );
  return null;
}

function Answered({ thread }: { thread: Thread }) {
  const outcome = cardOutcome(thread.card);
  return outcome === null ? null : <span className="truncate">{outcome}</span>;
}

/** How many replies, or nothing before the first, so a thread never shows a count it has not got. */
const repliesOf = (thread: Thread) =>
  thread.replies === 0
    ? null
    : thread.replies === 1
      ? t("thread.oneReply")
      : t("thread.replies", { count: String(thread.replies) });

/**
 * The repliers' 24 px avatars, most recent first, overlapping, ringed in the ground; past three a
 * +N tile. Before the first reply, the agent writing it.
 */
function Repliers({ thread, agent }: { thread: Thread; agent: Sender }) {
  const member = useMemberSender();
  const repliers =
    thread.repliers.length === 0 && thread.activeTurnId !== null
      ? [agent]
      : thread.repliers.map((who) => (who === "member" ? member : agent));
  if (repliers.length === 0) return null;
  return (
    <span className="flex flex-none -space-x-1 [&>span]:ring-2 [&>span]:ring-window">
      {repliers.slice(0, 3).map((who) => (
        <Avatar key={who.kind} {...who} size="sm" />
      ))}
      {repliers.length > 3 && (
        <span className="grid size-6 place-items-center rounded-md bg-surface-2 font-semibold text-small">
          +{repliers.length - 3}
        </span>
      )}
    </span>
  );
}

/**
 * The line under a message that has a thread, as Slack's: the repliers' avatars, the unread
 * dot while it has replies the member has not read, how many replies, and in the quieter colour
 * what it is doing (Needs you, Working…, Background work running) or when it last had a reply,
 * which View thread replaces while the line is pointed at or focused. It opens the thread.
 */
export function ThreadLine({
  thread,
  agent,
  onOpen,
}: {
  thread: Thread;
  /** The thread's agent, as its replies' sender. */
  agent: Sender;
  onOpen: () => void;
}) {
  const status = statusOf(thread);
  return (
    <button
      type="button"
      onClick={onOpen}
      className={`group/line control mt-1 mb-0.5 flex ${clearOfToolbar} items-center gap-2 justify-self-start rounded-md border border-transparent py-[3px] ps-1 pe-2 text-start text-ui hover:border-line hover:bg-card focus-visible:border-line focus-visible:bg-card`}
    >
      <Repliers thread={thread} agent={agent} />
      {thread.unreadFrom !== null && (
        <span className="size-2 flex-none rounded-full bg-fg">
          <span className="sr-only">{t("thread.unread")}</span>
        </span>
      )}
      {thread.replies > 0 && (
        <span className="flex-none font-bold">{repliesOf(thread)}</span>
      )}
      <span className="flex min-w-0 items-center gap-2 text-fg-3">
        {status ? (
          <Status status={status} agent={agent} replies={thread.replies} />
        ) : (
          <Answered thread={thread} />
        )}
        {/* Last reply and View thread share one cell, as wide as the wider, so the line keeps
            its width and its chevron its place when one replaces the other (design review). */}
        <span className="grid min-w-0 [&>*]:col-start-1 [&>*]:row-start-1">
          <span
            className={`truncate group-focus-visible/line:invisible group-hover/line:invisible ${status || thread.replies === 0 ? "invisible" : ""}`}
          >
            {t("thread.lastReply", {
              time: timeOf(thread.lastActivityAt, Date.now()),
            })}
          </span>
          {/* A thread with nothing else to say, such as a routine's run stopped before its first
              reply, says View thread at all times. */}
          <span
            className={`truncate text-fg-2 group-focus-visible/line:visible group-hover/line:visible ${status || thread.replies > 0 ? "invisible" : ""}`}
          >
            {t("thread.view")}
          </span>
        </span>
      </span>
      <span className="flex-none text-fg-3 [&>svg]:size-3">
        <ChevronIcon />
      </span>
    </button>
  );
}

/**
 * Above the member's reply that was also sent to the chat, as Slack's "replied to a thread:": the
 * thread icon, Replied to a thread: and the first line of the message the thread hangs on, which
 * opens the thread while it exists.
 */
export function RepliedToThread({
  line,
  onOpen,
}: {
  /** The parent's first line; View thread while the chat has not loaded it. Null once the thread is gone. */
  line: string | undefined | null;
  onOpen: () => void;
}) {
  return (
    <p
      className={`flex min-w-0 items-center gap-1.5 text-fg-2 text-small [&>svg]:size-3.5 [&>svg]:flex-none ${clearOfToolbar}`}
    >
      <ThreadIcon />
      <span className="flex-none">{t("thread.repliedTo")}</span>
      {line !== null && (
        <button
          type="button"
          onClick={onOpen}
          className="control min-w-0 truncate rounded-sm font-medium underline-offset-2 hover:text-fg hover:underline"
        >
          {line ?? t("thread.view")}
        </button>
      )}
    </p>
  );
}

/**
 * A result the thread's agent posted to the chat, as Codex folds delegated work: a quiet line
 * with the thread icon, Posted from a thread and the result's first words in plain text, which
 * opens in place to the result as Markdown on a rule, ending in View thread while the thread
 * exists. It starts closed whenever the chat opens; a search match inside it opens it.
 */
export function PostedNotice({
  id,
  text,
  reveal,
  onOpen,
}: {
  /** The posted message's item, which the chat's search finds it by. */
  id: string;
  text: string;
  /** A search shows it. */
  reveal: boolean;
  /** View thread; null once the thread is gone. */
  onOpen: (() => void) | null;
}) {
  const [open, setOpen] = useState(false);
  const [revealed, setRevealed] = useState(false);
  if (reveal !== revealed) {
    setRevealed(reveal);
    if (reveal) setOpen(true);
  }
  return (
    <div className="grid gap-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={`control -mx-1.5 flex min-w-0 ${clearOfToolbar} items-center gap-1.5 justify-self-start rounded-md px-1.5 py-[3px] text-start text-fg-2 text-ui hover:bg-hover hover:text-fg [&>svg]:size-3.5 [&>svg]:flex-none`}
      >
        <ThreadIcon />
        <span className="flex-none font-semibold text-fg">
          {t("thread.postedFromThread")}
        </span>
        {!open && <span className="min-w-0 truncate">{plainText(text)}</span>}
        <span
          className={`flex-none text-fg-3 [&>svg]:size-3 ${open ? "rotate-90" : ""}`}
        >
          <ChevronIcon />
        </span>
      </button>
      <div
        data-item={id}
        hidden={!open}
        className="ms-3 grid justify-items-start gap-2 border-line-strong border-s-2 ps-3"
      >
        <Markdown text={text} />
        {onOpen && (
          <button
            type="button"
            onClick={onOpen}
            className="control rounded-sm font-medium text-ui underline-offset-2 hover:underline"
          >
            {t("thread.view")}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * The divider under the parent message: how many replies follow, and the first reply's day when it
 * is another than the message's, so it stands for that day's divider (the double divider of 6 Dec).
 */
export function RepliesDivider({
  thread,
  day,
}: {
  thread: Thread | null;
  day: string | null;
}) {
  const words = [
    ...(thread && thread.replies > 0 ? [repliesOf(thread)] : []),
    ...(day === null ? [] : [day]),
  ].join(" · ");
  return (
    <div className="flex items-center gap-3 text-fg-2 text-small">
      {words !== "" && <span className="flex-none">{words}</span>}
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

/** A page of the Threads list, or the catalogue key of why it did not come. */
export type LoadThreads = (
  after: string | null,
  /** Only the failed threads, as the chat's `failedThreads` counts them. */
  failed?: boolean,
) => Promise<{ threads: Thread[]; next: string | null } | MessageKey>;

/**
 * Pages of a chat's threads, all or only the failed ones (`createPager`): the first read whenever
 * the host is ready and again as `again` changes (each Ready the window hears, so a page read before
 * a loss, quiet or not, and one that failed are read anew); the next with `more`. `onLoad` keeps
 * its chat for the page's life.
 */
function usePages(
  onLoad: LoadThreads,
  failed: boolean,
  ready: boolean,
  again: string,
) {
  const [state, setState] = useState<PagerState<Thread>>({
    rows: null,
    next: null,
    error: null,
  });
  const [pager] = useState(() =>
    createPager<Thread>(async (after) => {
      const page = await onLoad(after, failed);
      return typeof page === "string"
        ? page
        : { rows: page.threads, next: page.next };
    }, setState),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: reads the first page again as `again` changes, with each Ready
  useEffect(() => {
    if (ready) void pager.refresh();
  }, [pager, ready, again]);
  return { ...state, more: pager.more, patch: pager.patch };
}

/** An open card as `request/list` gives it, with its thread. */
export type OpenRequest = ClientResult<"request/list">["requests"][number];

/** A card by its thread and ID, as Close all names the cards it closes. */
export type CardRef = { threadId: string; requestId: string };

/** What Close all reads and does: the listed threads' open cards a page at a time, and closing some. */
export type OpenCards = {
  /** A page of the threads' open cards: the first, or the one after the cursor `after`. */
  load: (
    threadIds: string[],
    after: number | null,
  ) => Promise<ClientResult<"request/list"> | MessageKey>;
  /** Closes the cards named that are still open; resolves with why it did not, or null. */
  onCloseAll: (cards: CardRef[]) => Promise<MessageKey | null>;
};

/** What the Threads tab's menu does to a thread; each resolves why it did not, or null. */
export type ThreadActions = {
  /** Rename thread…: the member's title, which the host never replaces. */
  onRename: (threadId: string, title: string) => Promise<MessageKey | null>;
  onMarkUnread: (threadId: string) => Promise<MessageKey | null>;
  onDelete: (threadId: string) => Promise<MessageKey | null>;
};

/** Calls the listener with each header the host sends of the chat's threads; resolves the unsubscribe. */
export type OnHeader = (listener: (thread: Thread) => void) => () => void;

/** A chat's threads as ChatPane takes them: their lines, the Threads tab's pages and its menu. */
export type ChatThreads = TurnThreads & {
  onLoad: LoadThreads;
  onHeader: OnHeader;
} & ThreadActions;

/** What Show in chat needs: the chat's loaded turns as they are now, a page of older ones, and the jump. */
export type ShowInChat = {
  turns: () => Turn[] | null;
  onLoadTurns: LoadTurns;
  onShow: (target: JumpTarget) => void;
};

/**
 * Show in chat: Messages at the message the thread hangs on, marked as an Activity row's is,
 * its turn found in the chat's loaded turns or read from the host; resolves why not, or null.
 */
async function showParent(
  parent: MessageRef,
  { turns, onLoadTurns, onShow }: ShowInChat,
): Promise<MessageKey | null> {
  const holds = (turn: Turn) =>
    turn.items.some(({ id }) => id === parent.itemId);
  let turn = turns()?.find(holds);
  if (turn === undefined) {
    const page = await onLoadTurns({
      threadId: parent.threadId,
      holding: parent.itemId,
    });
    if (typeof page === "string") return page;
    turn = page.turns.findLast(holds);
  }
  if (turn === undefined) return "jump.gone";
  onShow({ ...parent, turnId: turn.id, words: [], wash: true });
  return null;
}

// The Threads tab, the agent's sessions as Claude's, Codex's and Hermes's lists keep them, calmer
// than those because the chat stays the main place: one list, newest activity first under day
// headings (Today, Yesterday, "Thursday, December 3"), each thread a two-line row on the shared
// list row, as the agent list draws an agent. The list holds the pages read and the host's busy
// threads, so one working or waiting shows wherever its page is; Show more threads reads the next
// page. Each row takes every header the host sends of its thread, whether or not the chat has
// loaded its message, and one that moves among the rows joins them (`withHeader`); a deleted one
// leaves at once, and focus goes to the row after it. Waiting for you, a chip shown only while the
// host counts something that waits, narrows the list to those threads, as a Slack search filter
// does, with Close all beside it. The tab names the page, so it has no heading of its own, and no
// search field: the app's search finds threads. It loads a page as it opens and again each time the
// host is back. Memoized: a streamed reply changes none of its parts.
export const ThreadsPage = memo(function ThreadsPage({
  onLoad,
  onHeader,
  onOpen,
  actions,
  show,
  list,
  cards,
  ready,
  tab,
}: {
  onLoad: LoadThreads;
  onHeader: OnHeader;
  onOpen: (threadId: string) => void;
  actions: ThreadActions;
  show: ShowInChat;
  list: ThreadList;
  cards: OpenCards;
  ready: boolean;
  /** The Threads tab, where focus goes once the list has no row to take it. */
  tab: RefObject<HTMLElement | null>;
}) {
  const pages = usePages(onLoad, false, ready, String(list.readies));
  // The failed ones are read again as their count moves too, so one that fails while the tab shows
  // joins its page, which stays one page long however many fail.
  const failedPages = usePages(
    onLoad,
    true,
    ready,
    `${list.readies} ${list.failed}`,
  );
  const [waitingOnly, setWaitingOnly] = useState(false);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const { rows: threads, next } = pages;
  const error = failure ?? pages.error ?? failedPages.error;
  // Each header the host sends of the chat's threads, to the rows read.
  const take = useStable((thread: Thread) => {
    pages.patch((rows) => withHeader(rows, thread, list.busy));
    failedPages.patch((rows) => replaced(rows, thread));
  });
  useEffect(() => onHeader(take), [onHeader, take]);
  const listed = useMemo(() => {
    const held = (page: Thread[] | null) =>
      (page ?? []).filter(({ id }) => !list.gone[id]);
    return tabThreads(held(threads), list, held(failedPages.rows));
  }, [threads, failedPages.rows, list]);
  // Once nothing waits, the chip goes with its selection and the whole list is back, so the next
  // thing that waits shows the chip unpressed and narrows nothing until it is clicked.
  if (waitingOnly && listed.waiting === null) setWaitingOnly(false);
  const only = waitingOnly && listed.waiting !== null;
  const shown = only ? (listed.waiting ?? []) : listed.threads;
  const act = (done: Promise<MessageKey | null>) =>
    void done.then((failed) => setFailure(failed));
  // Focus on a control that a change takes away (the chip and Close all once nothing waits, a row
  // deleted in another window or no longer waiting) goes to the Threads tab, as it does once the
  // list has no row to take it, so the keyboard keeps a place.
  const focused = useRef<Element | null>(null);
  useEffect(() => {
    if (focused.current?.isConnected !== false) return;
    focused.current = null;
    if (document.activeElement === document.body) tab.current?.focus();
  });
  // Where focus goes once a row is deleted: the row after it, else the one before, else the tab.
  const rows = useRef<HTMLUListElement>(null);
  const afterDelete = useRef<HTMLElement | null>(null);
  async function remove(
    threadId: string,
    index: number,
  ): Promise<MessageKey | null> {
    const failed = await actions.onDelete(threadId);
    const next = shown[index + 1] ?? shown[index - 1];
    if (failed === null)
      afterDelete.current =
        (next &&
          rows.current?.querySelector<HTMLElement>(
            `[data-thread="${next.id}"]`,
          )) ||
        tab.current;
    return failed;
  }
  return (
    <section
      aria-label={t("threads.title")}
      onFocus={(event) => {
        focused.current = event.target;
      }}
      onBlur={(event) => {
        if (
          event.relatedTarget !== null &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          focused.current = null;
      }}
      className="h-full overflow-y-auto"
    >
      <div className="mx-auto grid max-w-[760px] px-(--column-pad) pt-2 pb-6">
        {listed.waiting !== null && (
          <div className="flex h-9 items-center gap-2 pb-2">
            <button
              type="button"
              aria-pressed={only}
              onClick={() => setWaitingOnly(!only)}
              className="control inline-flex h-7 flex-none items-center gap-1.5 rounded-full border border-line-strong px-3 font-medium text-ui hover:bg-hover active:bg-press aria-pressed:border-fg aria-pressed:bg-fg aria-pressed:text-window aria-pressed:hover:opacity-90"
            >
              {t("threads.waiting")}
              <span className="tabular-nums">{list.mark.waiting}</span>
            </button>
            {only && shown.some(({ openCards }) => openCards > 0) && (
              <CloseAll threads={shown} cards={cards} ready={ready} tab={tab} />
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="flex items-center gap-2 text-error-fg">
            {t(error)}
            {failure && (
              <button
                type="button"
                onClick={() => setFailure(null)}
                className="control rounded-md px-1 font-medium text-fg hover:bg-hover"
              >
                {t("agent.dismiss")}
              </button>
            )}
          </p>
        )}
        {threads === null && pages.error === null && (
          <p className="flex items-center gap-2 text-fg-2">
            <Spinner />
            {t("threads.loading")}
          </p>
        )}
        {threads !== null && shown.length === 0 && (
          <p className="text-fg-2">{t("threads.empty")}</p>
        )}
        <ul ref={rows} className="grid">
          {shown.flatMap((thread, index) => {
            const day = dayLabel(thread.lastActivityAt, Date.now());
            const before = shown[index - 1];
            return [
              ...(before === undefined ||
              dayLabel(before.lastActivityAt, Date.now()) !== day
                ? [
                    <li
                      key={`day-${day}`}
                      role="presentation"
                      className="px-2 pt-2.5 pb-0.5 font-semibold text-fg-2 text-small first:pt-0"
                    >
                      <h3>{day}</h3>
                    </li>,
                  ]
                : []),
              <ThreadRow
                key={thread.id}
                thread={thread}
                ready={ready}
                onOpen={() => onOpen(thread.id)}
                onShowInChat={() =>
                  thread.parent && act(showParent(thread.parent, show))
                }
                onMarkUnread={() => act(actions.onMarkUnread(thread.id))}
                onRename={(title) => actions.onRename(thread.id, title)}
                onDelete={() => remove(thread.id, index)}
                afterDelete={afterDelete}
              />,
            ];
          })}
        </ul>
        {only && failedPages.next !== null && (
          <button
            type="button"
            onClick={() => void failedPages.more()}
            className="control mt-2 h-8 justify-self-start rounded-md px-2 font-medium hover:bg-hover"
          >
            {t("threads.moreWaiting")}
          </button>
        )}
        {!only && next !== null && (
          <button
            type="button"
            onClick={() => void pages.more()}
            className="control mt-2 h-8 justify-self-start rounded-md px-2 font-medium hover:bg-hover"
          >
            {t("threads.more")}
          </button>
        )}
      </div>
    </section>
  );
});

/** What Close all's confirmation says happens, for the questions and connections it closes. */
function closeAllSays(questions: number, connections: number): MessageKey {
  if (connections === 0)
    return questions === 1 ? "closeAll.question" : "closeAll.questions";
  if (questions === 0)
    return connections === 1 ? "closeAll.connection" : "closeAll.connections";
  return "closeAll.both";
}

// Close all on Waiting for you: its scope is the rows that showed open cards when the
// member clicked; it reads those threads' open cards (`request/list`, a page of threads at a time),
// then asks first, as a bulk dismiss does, naming each question and connection it closes and saying
// what happens (a question is skipped, a connection declined, and the agent hears of each), and
// closes those cards and no other. A read that fails says why beside it; a refusal stays in the
// dialog. Once they are closed, Close all goes with them, so focus goes to the Threads tab.
function CloseAll({
  threads,
  cards,
  ready,
  tab,
}: {
  threads: Thread[];
  cards: OpenCards;
  ready: boolean;
  tab: RefObject<HTMLElement | null>;
}) {
  const [listed, setListed] = useState<OpenRequest[]>([]);
  const [asking, setAsking] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  async function read() {
    if (!ready || reading) return;
    const ids = threads
      .filter(({ openCards }) => openCards > 0)
      .map(({ id }) => id);
    setReading(true);
    setError(null);
    const found: OpenRequest[] = [];
    for (let at = 0; at < ids.length; at += MAX_LISTED_THREADS) {
      const some = ids.slice(at, at + MAX_LISTED_THREADS);
      let after: number | null = null;
      do {
        const page = await cards.load(some, after);
        if (typeof page === "string") {
          setReading(false);
          return setError(page);
        }
        found.push(...page.requests);
        after = page.next;
      } while (after !== null);
    }
    setReading(false);
    setListed(found);
    setAsking(found.length > 0);
  }
  const { questions, connections } = countCards(listed.map(({ item }) => item));
  return (
    <>
      {error && (
        <span role="alert" className="ms-auto text-error-fg text-small">
          {t(error)}
        </span>
      )}
      <button
        ref={button}
        type="button"
        aria-disabled={!ready || reading}
        onClick={() => void read()}
        className={`${secondaryButton} ${error ? "" : "ms-auto"}`}
      >
        {reading && <Spinner />}
        {t("requests.closeAll")}
      </button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={
          listed.length === 1
            ? t("closeAll.titleOne")
            : t("closeAll.title", { n: String(listed.length) })
        }
        description={t(closeAllSays(questions, connections))}
        confirm="requests.closeAll"
        working="closeAll.closing"
        onConfirm={() =>
          cards.onCloseAll(
            listed.map(({ threadId, item }) => ({
              threadId,
              requestId: item.id,
            })),
          )
        }
        returnFocus={button}
        afterConfirm={tab}
      >
        {/* Every question whole, each of a card of several too, so the member reads all it skips;
            the list scrolls, by keyboard too, when it is long. */}
        <ul
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the list scrolls by keyboard
          tabIndex={0}
          aria-label={t("closeAll.list")}
          className="grid max-h-[40vh] gap-3 overflow-y-auto rounded-md focus-visible:focus-ring"
        >
          {listed.map((card) => (
            <li key={card.item.id} className="grid gap-0.5 text-ui">
              {askedOf(card.item.request).map((asked, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the card's questions in order, which never move
                <p key={index} className="whitespace-pre-wrap break-words">
                  <span className="font-semibold">
                    {t(
                      card.item.request.kind === "connect"
                        ? "closeAll.connectionLabel"
                        : "closeAll.questionLabel",
                    )}
                  </span>{" "}
                  {asked}
                </p>
              ))}
              {card.thread !== null && (
                <span className="break-words text-fg-2 text-small">
                  {t("closeAll.inThread", { title: card.thread })}
                </span>
              )}
            </li>
          ))}
        </ul>
      </ConfirmDialog>
    </>
  );
}

/**
 * A thread's row in words, for its accessible name, saying each live state and count the row shows
 * together, as the agent's row does (`describeRow`): title, failed, working, background work, how
 * many cards wait, unread, replies, time and preview.
 */
export function describeThread(thread: Thread, now: number): string {
  return [
    thread.title,
    thread.failed && t("thread.failed"),
    thread.activeTurnId !== null && t("turn.working"),
    thread.runningTasks > 0 &&
      t("agent.inBackground", { count: String(thread.runningTasks) }),
    thread.openCards > 0 &&
      t("agent.waiting", { count: String(thread.openCards) }),
    thread.unreadFrom !== null && t("thread.unread"),
    repliesOf(thread),
    timeOf(thread.lastActivityAt, now),
    thread.lastMessage && previewOf(thread),
  ]
    .filter((each) => typeof each === "string")
    .join(", ");
}

/**
 * Mark as unread is offered exactly while the host would mark a reply unread: the thread has a reply
 * row in Activity (`hasReply`, the host's own test, which leaves out a stopped reply and counts a
 * silent turn's posted result) and none unread.
 */
export function canMarkUnread(thread: Thread): boolean {
  return thread.hasReply && thread.unreadFrom === null;
}

// A thread's row on the Threads tab, on the shared list row as an agent's, its state shown as the
// agent list shows it: its title, bold while unread, then the agent list's live marks (the error
// mark, the turning ring, the layers with a count), and the time of its latest activity, whose
// place its ⋯ takes while the row is pointed at or focused. Under it, quieter, its newest message
// (You: before the member's), which says where the thread stands, as the title already names what
// it is about; at the end how many replies, and the badge of its open cards. A click opens it in
// the pane; its menu, from ⋯ or right-click, holds Show in chat, Mark as unread, Rename thread… and
// Delete thread…, which ask first.
function ThreadRow({
  thread,
  ready,
  onOpen,
  onShowInChat,
  onMarkUnread,
  onRename,
  onDelete,
  afterDelete,
}: {
  thread: Thread;
  ready: boolean;
  onOpen: () => void;
  onShowInChat: () => void;
  onMarkUnread: () => void;
  onRename: (title: string) => Promise<MessageKey | null>;
  onDelete: () => Promise<MessageKey | null>;
  /** Where focus goes once the thread is deleted, set as the deletion ends. */
  afterDelete: RefObject<HTMLElement | null>;
}) {
  const [asking, setAsking] = useState<"rename" | "delete" | null>(null);
  const actionsButton = useRef<HTMLButtonElement>(null);
  const reason = useId();
  const away = !ready;
  const unread = thread.unreadFrom !== null;
  const menu = (
    <>
      {away && <MenuReason id={reason}>{t("agent.unavailable")}</MenuReason>}
      {thread.parent && (
        <MenuItem waits={away} reason={reason} onSelect={onShowInChat}>
          <ArrowLeftIcon />
          {t("thread.showInChat")}
        </MenuItem>
      )}
      {canMarkUnread(thread) && (
        <MenuItem waits={away} reason={reason} onSelect={onMarkUnread}>
          <span className="grid size-4 flex-none place-items-center">
            <span className="size-2 rounded-full bg-current" />
          </span>
          {t("thread.markUnread")}
        </MenuItem>
      )}
      <MenuItem
        waits={away}
        reason={reason}
        onSelect={() => setAsking("rename")}
      >
        <PencilIcon />
        {t("thread.rename")}
      </MenuItem>
      <MenuSeparator />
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
  return (
    <li className="group relative">
      <ContextMenuOn items={menu}>
        <button
          type="button"
          data-thread={thread.id}
          aria-label={describeThread(thread, Date.now())}
          onClick={onOpen}
          className="control relative w-full rounded-md px-2 py-1 text-start hover:bg-hover focus-visible:outline-offset-[-2px] active:bg-press"
        >
          <ListRow
            name={thread.title}
            unread={unread}
            marks={
              <LiveMarks
                status={{
                  failed: thread.failed,
                  working: thread.activeTurnId !== null,
                  runningTasks: thread.runningTasks,
                }}
              />
            }
            trailing={
              <span className="group-focus-within:invisible group-hover:invisible group-has-[[aria-expanded=true]]:invisible">
                {clockOf(thread.lastActivityAt)}
              </span>
            }
            preview={thread.lastMessage ? previewOf(thread) : ""}
            badge={
              <>
                {thread.replies > 0 && (
                  <span className="flex flex-none items-center gap-1 text-fg-3 tabular-nums [&>svg]:size-3.5">
                    <ThreadIcon />
                    {thread.replies}
                  </span>
                )}
                {thread.openCards > 0 && (
                  <CountBadge count={thread.openCards} />
                )}
              </>
            }
          />
        </button>
      </ContextMenuOn>
      <DropdownOn
        items={menu}
        trigger={
          <IconButton
            ref={actionsButton}
            label={t("thread.actionsOf", { title: thread.title })}
            className="absolute end-1 top-1 h-5 w-6 opacity-0 focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100"
          >
            <MoreIcon />
          </IconButton>
        }
      />
      <RenameDialog
        open={asking === "rename"}
        onOpenChange={(open) => setAsking(open ? "rename" : null)}
        title={thread.title}
        onSave={onRename}
        returnFocus={actionsButton}
      />
      <ConfirmDialog
        open={asking === "delete"}
        onOpenChange={(open) => setAsking(open ? "delete" : null)}
        title={t("thread.deleteTitle")}
        description={t("thread.deleteDescription")}
        confirm="thread.deleteConfirm"
        working="dialog.deleting"
        danger
        onConfirm={onDelete}
        returnFocus={actionsButton}
        afterConfirm={afterDelete}
      />
    </li>
  );
}

/**
 * Rename thread…: the title in a field, chosen whole, saved with Save or Enter; the host keeps the
 * member's title for good. The dialog stays open with the reason when the host refuses.
 */
export function RenameDialog({
  open,
  onOpenChange,
  title,
  onSave,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  onSave: (title: string) => Promise<MessageKey | null>;
  returnFocus: RefObject<HTMLElement | null>;
}) {
  const [text, setText] = useState(title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const field = useId();
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setText(title);
      setError(null);
    }
  }
  const trimmed = text.trim();
  // The same words are saved too: the member's title is theirs, which the host then keeps.
  async function save() {
    if (saving || trimmed === "") return;
    setSaving(true);
    const failed = await onSave(trimmed);
    setSaving(false);
    setError(failed);
    if (failed === null) onOpenChange(false);
  }
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => saving || onOpenChange(next)}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={`${dialogOverlay} z-50`} />
        <Dialog.Content
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            const input = document.getElementById(field);
            if (input instanceof HTMLInputElement) input.select();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocus.current?.focus();
          }}
          className="fixed top-1/2 left-1/2 z-50 w-[min(420px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-line bg-card p-5 text-fg shadow-xl data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in"
        >
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <Dialog.Title className="font-semibold text-h1">
              {t("thread.renameTitle")}
            </Dialog.Title>
            <label htmlFor={field} className="grid gap-1.5">
              <span className="font-medium text-ui">
                {t("thread.renameField")}
              </span>
              <input
                id={field}
                value={text}
                maxLength={MAX_TITLE_LENGTH}
                onChange={(event) => setText(event.target.value)}
                className="h-9 rounded-md border border-line-strong bg-window px-3 outline-none focus-visible:focus-ring"
              />
            </label>
            {error && (
              <p role="alert" className="flex items-start gap-2 text-ui">
                <ErrorIcon />
                {t(error)}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-disabled={saving}
                  className={secondaryButton}
                >
                  {t("dialog.cancel")}
                </button>
              </Dialog.Close>
              <button
                type="submit"
                aria-disabled={saving || trimmed === ""}
                className={primaryButton}
              >
                {saving && <Spinner />}
                {t("dialog.save")}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
