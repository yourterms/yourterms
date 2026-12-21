import {
  type Agent,
  type FollowUpItem,
  type Item,
  type McpServerProposal,
  type Model,
  type RequestAnswer,
  type RequestItem,
  type Skill,
  type Thread,
  type ThreadParentItem,
  type Turn,
  unhandled,
} from "@yourterms/protocol";
import {
  type ComponentProps,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Virtualizer, type VirtualizerHandle } from "virtua";
import type { AgentMenuTab } from "../agent/AgentMenu.tsx";
import type { Attachment } from "../attachments.ts";
import type { Connection } from "../connection.ts";
import { ArrowDownIcon, RestoreIcon, RoutineIcon, Spinner } from "../icons.tsx";
import { quietLine } from "../look.ts";
import {
  actionKeys,
  Message,
  pointRow,
  type Sender,
  startsSelection,
  useMemberSender,
} from "../Message.tsx";
import { type MessageKey, requestErrorKey, t } from "../messages.ts";
import { Problem } from "../Problem.tsx";
import { type OpenThread, shownTurn } from "../runner/projection.ts";
import type { CardDraft, PendingSend, Submission } from "../runner/sends.ts";
import type { AgentChange } from "../sidebar/AgentRow.tsx";
import { useStable } from "../useStable.ts";
import type { SentFile } from "../viewer/store.ts";
import { Composer, type SlashCommand, type SlashMenu } from "./Composer.tsx";
import { type Compaction, ContextPanel } from "./ContextPanel.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { composerState, runningTurn } from "./composerState.ts";
import type { FileRead } from "./Files.tsx";
import { FindBar, type FindBarState } from "./Find.tsx";
import { FollowUps } from "./FollowUps.tsx";
import type { ForwardFrom } from "./Forward.tsx";
import {
  dayLabel,
  firstShownAt,
  layoutOf,
  placeReviews,
  repliesDay,
} from "./grouping.ts";
import { type ChatTab, ChatTabs, Header } from "./Header.tsx";
import { Markdown } from "./Markdown.tsx";
import {
  ArchivedBanner,
  DraftNotes,
  JumpNotice,
  RecoveryNotice,
  recoveryNotice,
} from "./Notices.tsx";
import { type ChosenCard, RequestBox, useBoxFold } from "./RequestBox.tsx";
import type { RequestHandlers } from "./RequestCard.tsx";
import { type DraftBox, earlierMessages, type Recall } from "./recall.ts";
import { Starters } from "./Starters.tsx";
import { SystemLine } from "./SystemLine.tsx";
import { THREAD_COMMAND } from "./slashPicker.ts";
import { BackgroundPage, type BackgroundWork } from "./Tasks.tsx";
import {
  type ChatThreads,
  type OpenCards,
  RepliesDivider,
  ThreadsPage,
  type TurnThreads,
} from "./Threads.tsx";
import type { NewMessage } from "./ToField.tsx";
import {
  type AgentTurns,
  againOf,
  DeletedMessage,
  Divider,
  LiveStatus,
  outcomeLabel,
  PendingReply,
  RecoverPrompt,
  RunSummary,
  TurnGroup,
  turnAction,
  type UseAgain,
  type UserItem,
  UserMessage,
  useMessageMenu,
} from "./Turn.tsx";
import { duration } from "./toolRows.ts";
import {
  type JumpRequest,
  type JumpTarget,
  type LoadTurns,
  type TurnWindow,
  useJump,
} from "./useJump.ts";
import { onLanding, useTail } from "./useTail.ts";
import {
  RowItem,
  RowMemory,
  useKeptRows,
  useRowKeys,
  useRows,
} from "./virtualRows.tsx";
import { WakeMarker } from "./WakeMarker.tsx";
import type { ThreadList } from "./waiting.ts";
import { type WakeMark, wakeMarks } from "./wakes.ts";

/** What an agent's chat adds: its agent, the host, files, cards and background work. */
export type AgentChat = {
  /** The chat's agent. */
  agent: Agent;
  /** The files added to the draft. */
  attachments: Attachment[];
  /** The draft's message is on its way while its files upload. */
  sendingFiles: boolean;
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (id: string) => void;
  /**
   * Puts the files of a message that came back into the draft, as uploaded, once `withText` put
   * its text there; why not when they do not fit beside the draft's, before either changes.
   */
  onRestoreFiles: (
    files: SentFile[],
    withText: () => boolean,
  ) => MessageKey | null;
  /**
   * Opens the agent's menu on a tab: from the header, and from the lines that say it changed; focus
   * goes back to `from` when it closes.
   */
  onOpenMenu: (tab: AgentMenuTab, from?: HTMLElement | null) => void;
  /** The chat's requests: the member's answers, and answering. */
  requests: RequestHandlers;
  /** Close all's cards on the Threads tab, in the agent's chat; none in a thread pane. */
  cards?: OpenCards;
  /** The header's More menu: a change to the agent, Reset chat and Delete agent. */
  onUpdateAgent: (change: AgentChange) => Promise<Agent | MessageKey>;
  onResetChat: () => Promise<MessageKey | null>;
  onDeleteAgent: () => Promise<MessageKey | null>;
  /** Where focus goes once the chat is reset, and once the agent is deleted. */
  afterReset?: () => HTMLElement | null;
  afterDelete?: () => HTMLElement | null;
  /** What the member put into each open card and has not sent, kept by the store. */
  cardDrafts: {
    drafts: Record<string, CardDraft>;
    onDraft: (requestId: string, draft: CardDraft | null) => void;
  };
  /**
   * Stops one of the chat's background tasks, or with null all of them (Stop all); resolves with
   * why it did not, or null.
   */
  onStopTasks: (taskId: string | null) => Promise<MessageKey | null>;
  /** Deletes one of the member's messages; resolves with why it did not, or null. */
  onDeleteMessage: (itemId: string) => Promise<MessageKey | null>;
  /** Forward message… on one of the conversation's messages. */
  onForward: (from: ForwardFrom) => void;
  /** One of the member's forwards sent again from itself, after its turn failed or stopped. */
  onForwardAgain: (item: UserItem) => Promise<MessageKey | null>;
  /** An empty Send: a turn without a message; resolves with why it did not, or null. */
  onResume: () => Promise<MessageKey | null>;
  /** The agent's skills for the composer's `/` picker. */
  skills: { list: Skill[] | null; onOpen: () => void };
  /** The Background work tab's reads and stops, and a task row's output. */
  background: BackgroundWork;
  /** Restore of an archived agent; resolves why not, or null. */
  onRestore: () => Promise<MessageKey | null>;
  /**
   * Search: a match to show or let go of, from the chat's search, Search across agents or an
   * Activity row; a page of turns apart from the chat's; and the chat's search bar.
   */
  find: {
    request: JumpRequest | null;
    /** The request is done, and goes. */
    onTaken: () => void;
    onLoadTurns: LoadTurns;
    /** Opens the chat's search, from the header's button. */
    onOpen: () => void;
    /** Shows Messages at `target`, as Show in chat on the Background work tab does. */
    onShow: (target: JumpTarget) => void;
    /** The search's bar while it is open, in the conversation that shows it. */
    bar: FindBarState | null;
  };
};

/**
 * The pane beside the chat: a thread on one of the chat's messages, which shows on top, with
 * Close, Delete thread and Also send to the chat.
 */
export type ThreadPane = {
  /** The message the thread hangs on, when the chat has it loaded. */
  parent: ThreadParentItem | null;
  /** A system line's icon and words, when the thread hangs on one (`systemLineOf`). */
  line: { icon: ReactNode; words: string } | null;
  onClose: () => void;
  /** Delete thread; null before the thread's first reply. Resolves why not, or null. */
  onDelete: (() => Promise<MessageKey | null>) | null;
  /** Where focus goes once the thread is deleted: back in the chat. */
  afterDelete: () => HTMLElement | null;
  /** Rename thread…; null before the thread exists. Resolves why not, or null. */
  onRename: ((title: string) => Promise<MessageKey | null>) | null;
  /** Delete on the member's message the thread hangs on, in its chat; resolves why not, or null. */
  onDeleteParent: (itemId: string) => Promise<MessageKey | null>;
  /** Also send to the chat is ticked for the next message. */
  alsoToChat: boolean;
  onAlsoToChat: (on: boolean) => void;
};

export type ChatPaneProps = {
  /**
   * The agent's chat, or in the pane a thread on one of its messages; null until the host has
   * listed it, and for a thread before its first reply.
   */
  thread: Thread | null;
  /**
   * In a chat: its threads, for the lines under its messages, Reply in thread and the Threads
   * list, with the list's pages. The same object while those stay, so a thread's change elsewhere
   * leaves the chat's turns alone.
   */
  threads?: ChatThreads;
  /** In a chat: its busy threads and what waits on the member, which the Threads tab marks and lists. */
  threadList?: ThreadList;
  /** In a chat: whether Messages is the tab shown, so its transcript counts as seen (Activity). */
  onMessagesShown?: (shown: boolean) => void;
  /** In the pane beside the chat: the thread's own parts. */
  pane?: ThreadPane;
  /** In the pane: the turn whose reply starts the replies unread when it opened, which New marks. */
  unreadFrom?: string | null;
  agent: AgentChat;
  /** New message's To: field, in the header's place while New message is open. */
  newMessage: NewMessage | null;
  /** Reads a sent or shared file, to open or download it. */
  onReadFile: (fileId: string) => Promise<FileRead>;
  /** The thread's turns, oldest first; null while the thread loads. */
  turns: Turn[] | null;
  /** The turns as text streams into them, which their rows show (`OpenThread.streamed`). */
  streamed: OpenThread["streamed"];
  /** The thread's live items, such as an open card, wherever their turn lies. */
  live: OpenThread["live"];
  /** The runner has turns before `turns`, which Load earlier messages fetches. */
  earlier: boolean;
  loadingEarlier: boolean;
  /** Why the last Load earlier messages failed, shown with Try again. */
  earlierError: MessageKey | null;
  onLoadEarlier: () => void;
  /** The latest message sent here while the transcript does not show its turn yet. */
  pending: PendingSend | null;
  /** The latest message sent here, when Stop withdrew it before the runner accepted it. */
  withdrawn: { submissionId: string; text: string; files: SentFile[] } | null;
  /** The thread may be behind the runner (loading, or catching up after a reconnect). */
  syncing: boolean;
  /** Stop was requested and the turn has not ended yet. */
  stopping: boolean;
  /** Stop can reach the running turn or the pending send: the runner is ready. */
  canStop: boolean;
  connection: Connection;
  /** Why the runner is unavailable; null while it is not. */
  unavailableReason: MessageKey | null;
  modelReady: boolean;
  /** The runner's models; null until the catalogue has loaded. */
  models: Model[] | null;
  /** The editor's text for this chat; the app keeps one draft per chat. */
  draft: string;
  /** The draft by identity, for the writes that wait on a read (`DraftBox`). */
  draftBox: DraftBox;
  onDraftChange: (text: string) => void;
  /**
   * Puts a recovered prompt in the draft, keeping the draft it replaces as a recovery copy; false,
   * changing nothing, when the storage refused the copy (`draftNotKept`).
   */
  onReplaceDraft: (text: string) => boolean;
  /**
   * Use again's text in place of the whole draft, its text and files, which becomes the newest
   * recovery copy, files and all.
   */
  onUseAgainText: (text: string) => void;
  /**
   * Up over a draft: as `onUseAgainText`, the draft kept also when it holds the same words; false,
   * changing nothing, when the storage refused the copy (`draftNotKept`).
   */
  onRecallOver: (text: string) => boolean;
  /**
   * Down past the newest: the newest recovery copy back as the draft, the box's text dropped;
   * false, changing nothing, when the storage refused it.
   */
  onRecallBack: () => boolean;
  /** The newest draft a recovered prompt replaced, which Restore earlier draft brings back. */
  recoveryCopy: string | null;
  /** The last action that would replace the draft did nothing, the storage refusing its copy. */
  draftNotKept: boolean;
  /** Brings back the newest recovery copy, keeping a draft it replaces as a copy. */
  onRestoreRecoveryCopy: () => void;
  onDismissRecoveryCopy: () => void;
  /**
   * True when the message left, false when not; a promise of either while its files upload.
   * `queue` sends it after the running reply.
   */
  onSend: (text: string, queue: boolean) => boolean | Promise<boolean>;
  /**
   * In an agent's chat, Start a thread: sends the message as the first message of a new
   * thread; `typed` is the draft as written, which leaves the box. Resolves as `onSend`.
   */
  onStartThread?: (text: string, typed: string) => boolean | Promise<boolean>;
  /** Send now, Withdraw, Remove and Edit of the messages waiting for the reply; Put back and Send of one offered back. */
  followUps: {
    onSendNow: (item: FollowUpItem) => Promise<MessageKey | null>;
    onWithdraw: (item: FollowUpItem) => Promise<MessageKey | null>;
    onEdit: (item: FollowUpItem) => Promise<MessageKey | null>;
    onPutBack: (item: FollowUpItem) => Promise<MessageKey | null>;
    onSend: (item: FollowUpItem) => Promise<MessageKey | null>;
    onPutBackSend: (submission: Submission) => Promise<MessageKey | null>;
    onRemoveSend: (submission: Submission) => Promise<MessageKey | null>;
  };
  /** The chat's sends that did not get through, other than the one the transcript shows. */
  unsent: Submission[];
  /** Why the last Send in this chat did not leave, until a send does; null otherwise. */
  sendError: MessageKey | null;
  onStop: () => void;
  /** Sends the pending message again with the same submission. */
  onRetryDelivery: () => void;
  /** Tries to reach the runner again after Runner unavailable. */
  onReconnect: () => void;
  /** The chat's heading, which takes focus when a chat is opened from the drawer. */
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** The message box, which takes focus on New message. */
  editorRef: RefObject<HTMLTextAreaElement | null>;
  /**
   * Compacts the open chat in a turn of its own; null once it started, or why not. Set only
   * while the app is connected to the runner.
   */
  onCompact: (() => Promise<MessageKey | null>) | null;
};

// The conversation pane: the header, its tabs, and the tab's page: Messages, the transcript
// and the composer; Threads, in a chat; or Background work. The thread pane has Messages and its
// own Background work, with its tasks and Stop all (code review: a thread keeps them). Messages
// stays laid out under another tab, so its place and its draft hold; a search match or Show in chat
// brings Messages back. New message has no tabs.
export function ChatPane(props: ChatPaneProps) {
  const { Root, rootLabel, columnPad, tabs } = regionOf(props);
  const [chosen, setChosen] = useState<ChatTab>("messages");
  const id = useId();
  // The request box's card and fold, which the transcript's Answer, Show in chat and an Activity
  // row set too.
  const [card, setCard] = useState<ChosenCard>(null);
  const [folded, setFolded] = useBoxFold();
  const box = useRef<HTMLElement>(null);
  // The Threads tab, where focus goes once the Threads page has no row to take it.
  const threadsTab = useRef<HTMLButtonElement>(null);
  const showCard = useStable((requestId: string) => {
    setChosen("messages");
    setCard(requestId);
    setFolded(false);
    requestAnimationFrame(() => box.current?.focus());
  });
  // The search's bar sits above every tab's page, so it can be typed in from any; a match in this
  // conversation brings Messages back to show it.
  const target = props.agent.find.request?.target;
  if (chosen !== "messages" && target && target.threadId === props.thread?.id)
    setChosen("messages");
  const scroller = useRef<HTMLElement>(null);
  const tab = props.newMessage ? "messages" : chosen;
  const { onMessagesShown } = props;
  useEffect(
    () => onMessagesShown?.(tab === "messages"),
    [onMessagesShown, tab],
  );
  return (
    <Root
      aria-label={rootLabel}
      className="@container flex min-h-0 min-w-0 flex-col"
    >
      <Header {...props} onFind={props.agent.find.onOpen} />
      {!props.newMessage && (
        <ChatTabs
          id={id}
          tabs={tabs}
          tab={tab}
          onTab={setChosen}
          threadsTab={threadsTab}
          threadsMark={props.threadList?.mark ?? null}
          messagesMark={props.pane ? 0 : (props.threadList?.messages ?? 0)}
          running={props.thread?.runningTasks ?? 0}
        />
      )}
      {props.agent.find.bar && (
        <FindBar
          {...props.agent.find.bar}
          onClosed={() => scroller.current?.focus()}
        />
      )}
      {/* The column's padding is set here, inside the width container, so its narrow value
          applies. */}
      <div className={`relative flex min-h-0 flex-1 flex-col ${columnPad}`}>
        <MessagesPanel
          {...props}
          panel={props.newMessage ? undefined : id}
          shown={tab === "messages"}
          scroller={scroller}
          card={card}
          onCard={setCard}
          folded={folded}
          onFold={setFolded}
          box={box}
          onShowCard={showCard}
        />
        {tab !== "messages" && (
          <TabPage {...props} id={id} tab={tab} threadsTab={threadsTab} />
        )}
      </div>
    </Root>
  );
}

/** Messages as the tabs' panel; nothing in New message, which has no tabs. */
function tabPanel(tabs: string | undefined) {
  return tabs === undefined
    ? {}
    : {
        role: "tabpanel",
        id: `${tabs}-messages`,
        "aria-labelledby": `${tabs}-tab-messages`,
      };
}

// Threads' or Background work's page, laid over Messages as the tab `tab`'s panel.
function TabPage(
  props: ChatPaneProps & {
    id: string;
    tab: "threads" | "background";
    threadsTab: RefObject<HTMLButtonElement | null>;
  },
) {
  const { thread, threads, threadList, turns } = props;
  const { cards, find } = props.agent;
  // The Threads page's own parts stay the same object while they do, so a streamed reply leaves it
  // unrendered (code review).
  const { onLoadTurns, onShow } = find;
  const loaded = useStable(() => turns);
  const show = useMemo(
    () => ({ turns: loaded, onLoadTurns, onShow }),
    [loaded, onLoadTurns, onShow],
  );
  return (
    <div
      role="tabpanel"
      id={`${props.id}-${props.tab}`}
      aria-labelledby={`${props.id}-tab-${props.tab}`}
      className="absolute inset-0 bg-window"
    >
      {props.tab === "threads" && threads && threadList && cards ? (
        <ThreadsPage
          onLoad={threads.onLoad}
          onHeader={threads.onHeader}
          onOpen={threads.onOpen}
          actions={threads}
          show={show}
          list={threadList}
          cards={cards}
          ready={props.connection === "ready"}
          tab={props.threadsTab}
        />
      ) : (
        <BackgroundPage
          // A page per thread: a reply place that gets its thread reads that thread's work afresh.
          key={thread?.id}
          running={thread?.runningTasks ?? 0}
          ready={props.connection === "ready"}
          revision={props.live
            .flatMap(({ item }) => (item.type === "task" ? [item.id] : []))
            .join()}
          work={props.agent.background}
          onShow={(turnId, itemId) =>
            thread &&
            props.agent.find.onShow({
              threadId: thread.id,
              turnId,
              itemId,
              words: [],
              wash: true,
            })
          }
        />
      )}
    </div>
  );
}

// Messages: the transcript, its rows across the pane from the sidebar as Slack's, not in a centred
// column, short chats against the composer as in Slack, the agent's status last in it; Jump to
// latest floating
// over its foot; and the composer docked below, with the status row under it. The transcript's scrollbar keeps its gutter, and the dock
// keeps the same, so the transcript, notices and composer share their edges at every width. Under
// another tab it stays laid out, hidden and inert.
function MessagesPanel(
  props: ChatPaneProps & {
    shown: boolean;
    /** The tabs' ID, which names Messages as their panel; none in New message. */
    panel: string | undefined;
    /** The transcript, which the search's bar gives focus back to. */
    scroller: RefObject<HTMLElement | null>;
    /** The request box's card, fold and element (`ChatPane`). */
    card: ChosenCard;
    onCard: (card: ChosenCard) => void;
    folded: boolean;
    onFold: (folded: boolean) => void;
    box: RefObject<HTMLElement | null>;
    /** Shows a card in the request box: the transcript's Answer. */
    onShowCard: (requestId: string) => void;
  },
) {
  const { thread, turns, pending, draft, editorRef: editor } = props;
  const threadId = thread?.id ?? null;
  const { scroller } = props;
  const content = useRef<HTMLDivElement>(null);
  const list = useRef<VirtualizerHandle>(null);
  // The member's choices in rows that scroll away (`useRowState`), for this conversation.
  const [rowMemory] = useState(() => new Map<string, unknown>());
  // The tail's `show`, which the search's jump uses and the tail is made after it.
  const placeAt = useRef((_at: Range | Element) => {});
  const { jump, view, shownTurns, streamed, earlier, jumpRoom } = useSearch(
    props,
    content,
    (at) => placeAt.current(at),
  );
  // The prompt Retry prompt put back, so the composer asks to review it until it changes.
  const [retried, setRetried] = useState<string | null>(null);
  const context = useContextPanel(props);

  const { status, action, followUp, blockedReason } = composerState(props);
  const recovery = recoveryNotice(props);
  // A chat with nothing in it yet offers starter choices; a thread starts on its message.
  // New message with its chip removed shows no agent's chat.
  const unaddressed = props.newMessage?.selected === null;
  const empty =
    !props.pane &&
    !unaddressed &&
    turns !== null &&
    turns.length === 0 &&
    !props.earlier &&
    pending === null;
  const archived = props.agent.agent.archived;
  const { transcriptLabel } = regionOf(props);
  const cards = openCards(props.live);
  useRequestedCard(props, cards);
  useFocusAfterCards(cards.length > 0, editor);

  // A send goes back to the latest turns and to the chat's end, where its reply begins;
  // Start a thread goes back too, its message joining the chat's end.
  function leaving(
    sending: () => boolean | Promise<boolean>,
  ): boolean | Promise<boolean> {
    jump.leave();
    const sent = sending();
    // At once, also for a send whose answer comes later: placed when its answer came, it moved the
    // view again once the reply had begun.
    if (sent !== false) tail.place();
    return sent;
  }
  // A message sent while the reply runs waits above the composer, so the view stays.
  const send = (text: string, queue: boolean) =>
    followUp
      ? props.onSend(text, queue)
      : leaving(() => props.onSend(text, queue));
  // An empty Send goes back to the latest turns as a send does.
  async function resume(): Promise<MessageKey | null> {
    jump.leave();
    const failed = await props.agent.onResume();
    if (failed === null) tail.place();
    return failed;
  }

  // Escape asks to stop a reply from the transcript or an empty editor; an unsent draft keeps
  // Escape for itself, and menus and dialogs close first.
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Escape" || action !== "stop") return;
    if (event.nativeEvent.isComposing) return;
    const target = event.target as Node;
    const inTranscript = scroller.current?.contains(target) ?? false;
    const inBlankEditor = target === editor.current && draft.trim() === "";
    if (inTranscript || inBlankEditor) props.onStop();
  }

  // Puts a recovered prompt into the message box and focuses it, the caret after the text;
  // `replace` keeps the draft it replaces as the recovery copy. False when the storage refused it.
  function restore(text: string, replace = false): boolean {
    editor.current?.focus();
    if (replace) return props.onReplaceDraft(text);
    props.onDraftChange(text);
    return true;
  }

  const putBack = usePutBack(props, restore, editor);
  const { restoreSend, onUseAgain } = putBack;

  const onRetryPrompt = useStable((text: string, replace: boolean) => {
    restore(text, replace);
    setRetried(text);
  });
  const agentTurns = useAgentTurns(
    props.agent,
    props.threads,
    props.shown,
    archived ? null : props.onShowCard,
  );
  const { laidOut, marks, layout, pendingLayout, firstAt } = useTranscript(
    shownTurns,
    props.threads,
    pending,
    view !== null,
    // A run thread's head stands for the first day divider, as a thread's message does.
    Boolean(props.pane?.parent) || Boolean(props.pane && props.thread?.run),
  );
  const hasDraft = draft.trim() !== "";

  // The transcript's rows, each named by its key (a turn's by its ID): what comes before the
  // turns, the turns, and a message on its way. Only those near the view are mounted (`Virtualizer`
  // below), with the ones the member is using (`useKeptRows`).
  const head = headRows(props, {
    empty,
    sender: agentTurns.sender,
    day: repliesDay(props.pane?.parent?.at, firstAt, Date.now()),
    ready: blockedReason === null,
    earlier: { ...earlier, transcript: scroller },
    onChoose: (text) => send(text, false),
    onUseAgain,
  });
  const { turnRows, sending } = shownRows(unaddressed, laidOut, view, pending);
  const rows = useRows(
    head.map(({ key }) => key as string),
    turnRows,
    sending !== null,
  );
  const running = runningTurn(props);
  const { live, fresh } = latest(view === null, status, pending, turnRows);
  // The reply's placeholder while the agent works.
  const placeholder = (activity: string | null) =>
    live && (
      <WorkingPlaceholder
        status={live}
        activity={activity}
        name={props.agent.agent.name}
        pending={pending}
        active={running}
      />
    );
  const row = rowsOf({
    head,
    turns: turnRows,
    streamed,
    pending: sending,
    pendingRow: (sending) => (
      <PendingGroup
        key="pending"
        pending={sending}
        layout={pendingLayout}
        draft={draft}
        connection={props.connection}
        onRetryDelivery={props.onRetryDelivery}
        onRestore={(text, replace) => restoreSend(text, replace, sending.files)}
        onEdit={() => editor.current?.focus()}
        onReadFile={props.onReadFile}
        reply={
          live && !sending.startsThread ? (
            <PendingReply
              at={sending.sentAt}
              agent={agentTurns}
              placeholder={placeholder(null)}
            />
          ) : null
        }
      />
    ),
    layout,
    marks,
    hasDraft,
    props: {
      unreadFrom: props.unreadFrom,
      earlier: Boolean(props.earlier),
      onRetryPrompt,
      onUseAgain,
      onReadFile: props.onReadFile,
      agent: agentTurns,
      target: jump.target,
    },
  });
  const tail = useTail({
    scroller,
    content,
    list,
    rows,
    startMargin: listStart,
    chatId: threadId,
    loaded: turns !== null,
    working: live !== null,
    fresh,
  });
  placeAt.current = tail.show;
  useLanding(threadId, () => {
    jump.leave();
    tail.land();
  });
  const kept = useKeptRows(scroller, rows, jump.target?.turnId);
  const onRowKey = useRowKeys(scroller, list, rows.keys.length);
  const prepended = usePrepended(turnRows);

  useReturned(pending, props.withdrawn, draft, (text, files) =>
    restoreSend(text, false, files),
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape from the transcript or an empty editor inside it asks to stop the reply
    <div
      {...tabPanel(props.panel)}
      inert={!props.shown}
      onKeyDown={onKeyDown}
      className="flex min-h-0 flex-1 flex-col inert:invisible"
    >
      <JumpNotice status={jump.status} />

      {archived && (
        <ArchivedBanner
          ready={props.connection === "ready"}
          onRestore={props.agent.onRestore}
        />
      )}

      <div className="relative min-h-0 flex-1">
        <section
          ref={scroller}
          aria-label={transcriptLabel}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the transcript scrolls by keyboard
          tabIndex={0}
          onScroll={tail.onScroll}
          onKeyDown={onRowKey}
          onPointerDown={selecting}
          onPointerMove={pointRow}
          onPointerLeave={pointRow}
          // The view moves only by virtua and `useTail`: the browser's scroll anchoring would follow
          // a reply growing above the room at the content's end.
          className="relative h-full overflow-y-auto [overflow-anchor:none] [scrollbar-gutter:stable] focus-visible:-outline-offset-2"
        >
          {/* Room above the first message for its floating toolbar (`listStart`); a short chat
              sits at the foot, against the composer, until a send holds its rows at the top. The
              status row gives way to the reply's header once the reply shows (`aria-busy`). */}
          <div
            ref={content}
            className={`grid min-h-full ${tail.aligned ? "content-start" : "content-end"} pt-8 ${jumpRoom}`}
          >
            <LiveStatus.Provider value={liveStatus(running, live, placeholder)}>
              <RowMemory.Provider value={rowMemory}>
                <Virtualizer
                  // Each chat is a list of its own, measured afresh.
                  key={threadId}
                  ref={list}
                  scrollRef={scroller}
                  startMargin={listStart}
                  data={rows.keys}
                  item={RowItem}
                  keepMounted={kept}
                  // Earlier turns put before the first keep the reader's place from the end.
                  shift={prepended}
                >
                  {row}
                </Virtualizer>
              </RowMemory.Provider>
            </LiveStatus.Provider>
            {/* What a reply's placeholder took, kept as the turn ends while it shows, so nothing
                on screen moves then. */}
            <div ref={tail.foot} style={{ minHeight: tail.room }} />
          </div>
          <JumpToNewest
            // Also while a match's page stands in for the latest turns.
            shown={tail.jumpVisible || view !== null}
            working={live !== null}
            name={props.agent.agent.name}
            onJump={(keyboard) => {
              jump.leave();
              tail.jumpToLatest(view === null, keyboard);
            }}
            onBack={() => scroller.current?.focus()}
          />
        </section>
        {/* The transcript fades out under the header, as in Codex; the content's padding keeps its
            first line clear of the fade. */}
        <div className="pointer-events-none absolute start-0 end-2.5 top-0 h-4 bg-linear-to-b from-window" />
      </div>

      <div className="pe-2.5">
        <div className="w-full px-(--column-pad) pt-1.5 pb-1">
          {/* What stands above the composer keeps a gap from it, as the last message does; with
              nothing there the wrapper goes too. */}
          <div className="mb-2 empty:hidden">
            <RecoveryNotice notice={recovery} {...props} />
            <FollowUps
              key={threadId}
              unsent={props.unsent}
              items={waitingFollowUps(props.live)}
              ready={props.connection === "ready"}
              {...props.followUps}
            />
            {!archived && (
              <RequestBox
                cards={cards}
                chosen={props.card}
                onChoose={props.onCard}
                handlers={agentTurns}
                boxRef={props.box}
                folded={props.folded}
                onFold={props.onFold}
                drafts={props.agent.cardDrafts.drafts}
                onDraft={props.agent.cardDrafts.onDraft}
              />
            )}
            <SendError error={props.sendError ?? putBack.failed} />
          </div>
          {!archived && (
            <Composer
              draft={draft}
              onDraftChange={props.onDraftChange}
              action={action}
              followUp={followUp}
              blockedReason={blockedReason}
              reasonShownAbove={recovery !== null}
              stopUnavailable={!props.canStop}
              onSend={send}
              onStop={props.onStop}
              editorRef={editor}
              status={
                <StatusAnnouncement
                  status={status}
                  name={props.agent.agent.name}
                  threadId={threadId}
                  turns={turns}
                  pending={pending}
                />
              }
              notes={
                status === null && (
                  <DraftNotes
                    {...props}
                    recoveryCopy={shownCopy(props)}
                    onRestore={(text, replace) =>
                      restoreSend(text, replace, props.withdrawn?.files ?? [])
                    }
                    onRestoreRecoveryCopy={() => {
                      props.onRestoreRecoveryCopy();
                      editor.current?.focus();
                    }}
                  />
                )
              }
              hint={draftHint(props, retried)}
              attach={attachOf(props)}
              tools={<ContextRing {...props} contextPanel={context} />}
              slash={slashMenu(props, context)}
              placeholder={placeholderOf(props)}
              aside={<AlsoToChat pane={props.pane} />}
              startThread={threadStarter(props, leaving)}
              onResume={threadId === null ? undefined : resume}
              recall={recallOf(props)}
              box={props.draftBox}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Putting a message back in the message box: one that came back (not sent, or withdrawn by Stop)
 * goes back whole, its text with its files, or nothing while its files do not fit beside the
 * draft's (`restoreSend`); Use again on the member's message puts its text there, a draft there
 * kept as the recovery copy, as Edit and send again's Replace keeps it (`onUseAgain`). `failed`
 * says why one did not go back, until the draft or its files change, for good.
 */
function usePutBack(
  { agent, draftBox, onUseAgainText }: ChatPaneProps,
  restore: (text: string, replace: boolean) => boolean,
  editor: RefObject<HTMLTextAreaElement | null>,
) {
  const files = agent.attachments.length;
  const [failed, setFailed] = useState<{
    reason: MessageKey;
    revision: number;
    files: number;
  } | null>(null);
  if (
    failed !== null &&
    (failed.revision !== draftBox.revision || failed.files !== files)
  )
    setFailed(null);
  function restoreSend(text: string, replace: boolean, sent: SentFile[]) {
    // All or nothing: its files go in only once its text did.
    const why = agent.onRestoreFiles(sent, () => restore(text, replace));
    setFailed(why && { reason: why, revision: draftBox.now(), files });
  }
  // The caret goes to the text's end with nothing selected, also when the words were there already,
  // and only while the box holds the draft Use again wrote (`revision`): a later placement, as the
  // menu gives focus back, leaves a box Up has written since alone.
  const onUseAgain = useStable((item: UserItem) => {
    onUseAgainText(item.text);
    const revision = draftBox.now();
    const box = editor.current;
    const place = () => {
      if (draftBox.now() !== revision || editor.current !== box) return;
      const end = editor.current?.value.length ?? 0;
      editor.current?.focus();
      editor.current?.setSelectionRange(end, end);
    };
    place();
    // Again once the menu it was chosen in has given focus back to its button.
    requestAnimationFrame(place);
  });
  return {
    failed: failed?.revision === draftBox.revision ? failed.reason : null,
    restoreSend,
    // None in an archived chat, which has no message box, nor while a message with files is on
    // its way, so no recovery copy holds a file still uploading.
    onUseAgain:
      agent.agent.archived || agent.sendingFiles ? undefined : onUseAgain,
  };
}

/** The last card answered from inside the box takes the box with it: focus goes to the message box. */
function useFocusAfterCards(
  anyCard: boolean,
  editor: RefObject<HTMLTextAreaElement | null>,
) {
  const hadCard = useRef(anyCard);
  useEffect(() => {
    if (hadCard.current && !anyCard && document.activeElement === document.body)
      editor.current?.focus();
    hadCard.current = anyCard;
  }, [anyCard, editor]);
}

/**
 * A send made elsewhere to the conversation `threadId`, as a forward to it, goes back to its latest
 * turns and its end, as one from its composer does (`landAtEnd`): `land`, as of the latest render.
 */
function useLanding(threadId: string | null, land: () => void) {
  const latest = useRef(land);
  latest.current = land;
  useEffect(
    () =>
      threadId === null
        ? undefined
        : onLanding(threadId, () => latest.current()),
    [threadId],
  );
}

/**
 * Jump to newest message (`shown` while more lies below), floating centred above the composer, as
 * most chat products place it, so it takes no row,
 * nothing moves when it comes or goes, and it covers little of the text; it stands inside the
 * transcript, so the wheel over it scrolls the transcript. While the reply runs below (`working`), it says the agent is working. A press
 * from the keyboard takes focus to the transcript (`onJump(true)`); a click leaves it in the
 * message box.
 */
function JumpToNewest({
  shown,
  working,
  name,
  onJump,
  onBack,
}: {
  shown: boolean;
  working: boolean;
  /** The agent's. */
  name: string;
  onJump: (keyboard: boolean) => void;
  /** Shift+Tab: back to the transcript. */
  onBack: () => void;
}) {
  if (!shown) return null;
  return (
    <>
      {/* Centred in the transcript's column above the composer, stuck to the view's foot inside
          the scrolling element at no height, so the wheel over it scrolls the transcript as over
          the text around it, and the content's size does not change. */}
      <div className="pointer-events-none sticky bottom-3 flex h-0 items-end justify-center">
        <button
          type="button"
          aria-label={
            working ? t("chat.jumpWhileWorking", { name }) : undefined
          }
          // A click leaves focus where it was, as in the message box.
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => onJump(event.detail === 0)}
          // Back from here is the transcript where the member reads, not the newest row, which
          // stays mounted far below.
          onKeyDown={(event) => {
            if (event.key !== "Tab" || !event.shiftKey) return;
            event.preventDefault();
            onBack();
          }}
          className="control pointer-events-auto inline-flex h-7 items-center gap-1.5 rounded-full border border-line-strong bg-card px-3 font-medium shadow-sm hover:bg-sunk"
        >
          <ArrowDownIcon />
          {working ? t("turn.agentWorking", { name }) : t("chat.jumpToLatest")}
        </button>
      </div>
    </>
  );
}

// The transcript's wake markers, its days and grouping (`layoutOf`), the same for a message on its
// way (`pendingLayout`), laid out as the turn it becomes so nothing moves when the runner accepts
// it.
function useTranscript(
  shown: Turn[] | null,
  threads: TurnThreads | undefined,
  pending: PendingSend | null,
  matchPage: boolean,
  /** In a thread pane under its message: the replies divider stands for the first day divider. */
  underParent: boolean,
) {
  // A background review's lines stand in time as turns of their own.
  const turns = useMemo(() => shown && placeReviews(shown), [shown]);
  const marks = useMemo(
    () => (turns ? wakeMarks(turns, threads?.taken ?? (() => false)) : []),
    [turns, threads],
  );
  // A match's page stands in for the latest turns and shows no message on its way.
  const sending = matchPage ? null : pending;
  // The pending message counts as shown, so a first reply still on its way dates the divider too.
  const { layouts, firstAt } = useMemo(() => {
    const sent = sending && asTurn(sending);
    const laid = sent ? [...(turns ?? []), sent] : (turns ?? []);
    const hasThread = (id: string) => threads?.on(id) !== undefined;
    return {
      layouts: layoutOf(
        laid,
        Date.now(),
        hasThread,
        marks,
        undefined,
        underParent,
      ),
      firstAt: firstShownAt(laid, hasThread, marks),
    };
  }, [turns, sending, threads, marks, underParent]);
  return {
    laidOut: turns,
    marks,
    layout: layouts,
    pendingLayout: (sending && layouts.at(-1)) || noLayout,
    firstAt,
  };
}

/** A message on its way as the turn it becomes, for its place in the layout. */
function asTurn(pending: PendingSend): Turn {
  return {
    id: `pending:${pending.submissionId}`,
    submissionId: pending.submissionId,
    modelId: "",
    status: "inProgress",
    startedAt: pending.sentAt ?? Date.now(),
    items: [
      { type: "userMessage", id: pending.submissionId, text: pending.text },
    ],
  };
}

/** The note for the draft: the storage refused its copy, or Review and send as a new turn. */
function draftHint(
  { draftNotKept, draft }: ChatPaneProps,
  retried: string | null,
): MessageKey | null {
  if (draftNotKept) return "recover.noRoom";
  return retried !== null && draft === retried ? "recover.review" : null;
}

/**
 * The recovery copy Restore earlier draft offers: none while a message with files is on its way,
 * as no Up or Use again, so a copy never takes a file still uploading.
 */
function shownCopy({ agent, recoveryCopy }: ChatPaneProps): string | null {
  return agent.sendingFiles ? null : recoveryCopy;
}

/**
 * Up's earlier messages: this conversation's, read from the turns the window holds. None in New
 * message, whose box starts a message rather than going on with the chat it shows, nor while a
 * message with files is on its way, so no recovery copy holds a file still uploading.
 */
function recallOf({
  newMessage,
  turns,
  agent,
  onRecallOver,
  onRecallBack,
}: ChatPaneProps): Recall | undefined {
  if (newMessage || agent.sendingFiles) return undefined;
  return {
    earlier: () => earlierMessages(turns ?? []),
    over: onRecallOver,
    back: onRecallBack,
  };
}

// Add files, except in New message before a recipient is chosen, since files go to an agent.
function attachOf({ agent, newMessage }: ChatPaneProps) {
  if (newMessage?.selected === null) return undefined;
  return {
    attachments: agent.attachments,
    onAdd: agent.onAddFiles,
    onRemove: agent.onRemoveAttachment,
  };
}

// The context ring before Send, in every chat shown, empty until the host has counted the
// chat; none in New message before a recipient is chosen, whose chat is not shown.
function ContextRing(
  props: ChatPaneProps & {
    contextPanel: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      compaction: Compaction | null;
    };
  },
) {
  if (!props.thread || props.newMessage?.selected === null) return null;
  const model = props.models?.find(({ id }) => id === props.thread?.modelId);
  return (
    <ContextPanel
      context={props.thread.context ?? null}
      modelName={model?.displayName ?? null}
      modelUnavailable={props.models !== null && model === undefined}
      compactAt={props.agent.agent.compactAt}
      open={props.contextPanel.open}
      onOpenChange={props.contextPanel.onOpenChange}
      compaction={props.contextPanel.compaction}
    />
  );
}

// In a thread, under the message box at the status row's end, as Slack's: Also send to the chat
// for the next message.
function AlsoToChat({ pane }: { pane: ThreadPane | undefined }) {
  if (!pane) return null;
  return (
    <label className="ms-auto inline-flex flex-none items-center gap-1.5 text-fg-2 text-small">
      <input
        type="checkbox"
        checked={pane.alsoToChat}
        onChange={(event) => pane.onAlsoToChat(event.currentTarget.checked)}
        className="size-3.5 accent-accent"
      />
      {t("thread.alsoToChat")}
    </label>
  );
}

// What an agent's chat gives its turns, the same object until the answers, the connection or the
// agent's name or colour change, so the turns that did not change skip rendering.
function useAgentTurns(
  agent: AgentChat,
  threads: TurnThreads | undefined,
  /** Messages shows, not covered by another tab: its open task outputs are read again. */
  shown: boolean,
  /** Shows a card in the request box: a card's Answer; null in an archived chat. */
  onShowRequest: ((requestId: string) => void) | null,
): AgentTurns {
  const onAnswer = useStable(
    (requestId: string, answer: RequestAnswer | null) =>
      agent.requests.onAnswer(requestId, answer),
  );
  const onConnect = useStable(
    (requestId: string, proposal: McpServerProposal) =>
      agent.requests.onConnect(requestId, proposal),
  );
  const onOpenMenu = useStable((tab: AgentMenuTab) => agent.onOpenMenu(tab));
  const onStopTask = useStable((taskId: string) => agent.onStopTasks(taskId));
  const onReadOutput = useStable((taskId: string) =>
    agent.background.output(taskId),
  );
  const onDeleteMessage = useStable((itemId: string) =>
    agent.onDeleteMessage(itemId),
  );
  const onForward = useStable((from: ForwardFrom) => agent.onForward(from));
  const onForwardAgain = useStable((item: UserItem) =>
    agent.onForwardAgain(item),
  );
  const onLoadServers = useStable(() => agent.requests.onLoadServers());
  const { answers, ready, servers } = agent.requests;
  const { name, color } = agent.agent;
  return useMemo(
    () => ({
      sender: { name, color, kind: "agent" as const },
      ...(threads && { threads }),
      answers,
      ready,
      onAnswer,
      onConnect,
      servers,
      onLoadServers,
      onOpenMenu,
      tasks: { ready, shown, output: onReadOutput, onStop: onStopTask },
      onDeleteMessage,
      onForward,
      onForwardAgain,
      onShowRequest,
    }),
    [
      name,
      color,
      threads,
      answers,
      ready,
      onAnswer,
      onConnect,
      servers,
      onLoadServers,
      onOpenMenu,
      onReadOutput,
      onStopTask,
      shown,
      onShowRequest,
      onDeleteMessage,
      onForward,
      onForwardAgain,
    ],
  );
}

// The context panel's state and Compact, which the meter and `/context` open and which
// `/compact` runs too. A compaction that starts closes the panel; its line then follows in the
// chat. Another chat starts with the panel closed.
function useContextPanel({ thread, onCompact }: ChatPaneProps) {
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [shownThread, setShownThread] = useState(thread?.id);
  if (thread?.id !== shownThread) {
    setShownThread(thread?.id);
    setOpen(false);
    setError(null);
  }
  const working = thread?.activeTurnId != null;

  function onOpenChange(next: boolean) {
    if (next) setError(null);
    setOpen(next);
  }

  async function compact() {
    if (!onCompact || sending || working) return;
    setSending(true);
    setError(null);
    const failed = await onCompact();
    setSending(false);
    setError(failed);
    if (failed === null) setOpen(false);
  }

  return {
    open,
    onOpenChange,
    /** The host has counted the chat, so Compact is offered. */
    counted: thread?.context !== undefined,
    compaction: onCompact && {
      sending,
      error,
      working,
      onCompact: () => void compact(),
    },
    /** `/compact`: the panel opens and the compaction starts from it. */
    compactFromMenu() {
      onOpenChange(true);
      void compact();
    },
  };
}

/**
 * Start a thread in the composer: in an agent's chat, not in New message; `leaving` goes
 * back to the chat's end and follows it, as a send does, since the message joins the chat there.
 */
function threadStarter(
  { onStartThread, newMessage, agent }: ChatPaneProps,
  leaving: (
    sending: () => boolean | Promise<boolean>,
  ) => boolean | Promise<boolean>,
) {
  if (!onStartThread || newMessage) return undefined;
  return {
    onStart: (text: string, typed: string) =>
      leaving(() => onStartThread(text, typed)),
    note: t("composer.startThreadNote", { name: agent.agent.name }),
  };
}

// The `/` menu's commands: Compact once the host has
// counted the chat, the context panel whenever a chat shows; the agent's memory, skills and
// connections; then its skills.
function slashMenu(
  props: ChatPaneProps,
  context: ReturnType<typeof useContextPanel>,
): SlashMenu {
  const command = (command: string, description: MessageKey): SlashCommand => ({
    name: command,
    description: t(description, { name: props.agent.agent.name }),
  });
  const commands = [
    ...(context.counted && context.compaction
      ? [command("compact", "slash.compact")]
      : []),
    ...(props.thread ? [command("context", "slash.context")] : []),
    ...(props.onStartThread && !props.newMessage
      ? [command(THREAD_COMMAND, "slash.thread")]
      : []),
    command("memory", "slash.memory"),
    command("skills", "slash.skillsTab"),
    command("connections", "slash.connections"),
  ];
  return {
    commands,
    onCommand(chosen) {
      if (chosen === "compact") context.compactFromMenu();
      else if (chosen === "context") context.onOpenChange(true);
      else if (
        chosen === "memory" ||
        chosen === "skills" ||
        chosen === "connections"
      )
        props.agent.onOpenMenu(chosen);
    },
    skills: props.agent.skills,
  };
}

// The messages waiting for the running reply, wherever their turn lies, in the order sent. Each
// kind of live item says whether it is one.
function waitingFollowUps(live: OpenThread["live"]): FollowUpItem[] {
  return live.flatMap(({ item }) => {
    switch (item.type) {
      case "followUp":
        return [item];
      case "request":
      case "task":
        return [];
      default:
        return unhandled(item);
    }
  });
}

// A message that was not sent, or that Stop withdrew, goes back into an empty editor, once, with
// its files (`restoreSend`); into a draft with words it is only offered.
function useReturned(
  pending: PendingSend | null,
  withdrawn: ChatPaneProps["withdrawn"],
  draft: string,
  restore: (text: string, files: SentFile[]) => void,
) {
  const restored = useRef(new Set<string>());
  const returned =
    pending?.state === "notSent"
      ? {
          submissionId: pending.submissionId,
          text: pending.draft,
          files: pending.files,
        }
      : withdrawn;
  useEffect(() => {
    if (returned === null || restored.current.has(returned.submissionId))
      return;
    restored.current.add(returned.submissionId);
    if (draft === "") restore(returned.text, returned.files);
  });
}

// An Activity row opening at an open card shows it in the request box.
function useRequestedCard(
  props: ChatPaneProps & { onCard: (card: ChosenCard) => void },
  cards: RequestItem[],
) {
  const requested = props.agent.find.request?.target;
  const card =
    requested?.threadId === props.thread?.id &&
    cards.some(({ id }) => id === requested?.itemId)
      ? (requested?.itemId ?? null)
      : null;
  const { onCard } = props;
  useEffect(() => {
    if (card) onCard(card);
  }, [card, onCard]);
}

// The conversation's cards waiting for the member, wherever their turn lies, in the order asked.
function openCards(live: OpenThread["live"]): RequestItem[] {
  return live.flatMap(({ item }) => (item.type === "request" ? [item] : []));
}

/**
 * The status the chat shows (`live`) and its newest row while nothing in it can be read yet
 * (`fresh`): for the latest turns only, not for a match's page of older ones in their place.
 */
function latest(
  latestShown: boolean,
  status: MessageKey | null,
  pending: PendingSend | null,
  turns: Turn[],
) {
  return latestShown
    ? { live: status, fresh: freshRow(pending, turns) }
    : { live: null, fresh: null };
}

/** The running turn's placeholder maker, while the agent works on it. */
function liveStatus(
  running: Turn | undefined,
  live: MessageKey | null,
  placeholder: (activity: string | null) => ReactNode,
) {
  return running && live ? { turnId: running.id, placeholder } : null;
}

/**
 * The newest row while nothing in it can be read yet: a send on its way, by its submission, or the
 * latest turn before any of the agent's text, as a turn that starts or a message a thread also sent
 * to the chat; null otherwise. A send whose delivery needs the member is not on its way.
 */
function freshRow(pending: PendingSend | null, turns: Turn[]): string | null {
  if (pending?.state === "sending" || pending?.state === "starting")
    return pending.submissionId;
  const last = turns.at(-1);
  return last?.items.some((item) => item.type === "agentMessage") === false
    ? last.id
    : null;
}

// A search match in the transcript (`find.request`), and while one far back shows, its page in
// place of the latest turns, with its own earlier pages.
function useSearch(
  props: ChatPaneProps,
  content: RefObject<HTMLElement | null>,
  place: (at: Range | Element) => void,
) {
  const { request, onTaken, onLoadTurns } = props.agent.find;
  const jump = useJump({
    highlight: props.pane ? "find-pane" : "find",
    threadId: props.thread?.id ?? null,
    turns: props.turns,
    content,
    place,
    onLoadTurns,
  });
  // A match is its thread's, in the chat or the pane; the other lets go of its own, so one match
  // shows at a time. The one that shows it takes the request, so coming back to the chat does
  // not show it again; a request to let go is taken by both at once.
  const shown = props.thread?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a request is taken as it or the thread shown changes, not as `jump` and `onTaken` are made anew each render
  useEffect(() => {
    if (request === null) return;
    const { target } = request;
    const mine = target !== null && target.threadId === shown;
    jump.to(mine ? target : null);
    if (mine || target === null) onTaken();
  }, [request, shown]);
  const view = jump.view;
  return {
    jump,
    view,
    shownTurns: view?.turns ?? props.turns,
    // A match's page shows its turns as it read them.
    streamed: view === null ? props.streamed : {},
    /**
     * Room under the transcript's content on a match's page, which may be too short to scroll, so
     * the floating Jump to latest never covers the match.
     */
    jumpRoom: view === null ? "" : "pb-12",
    earlier:
      view === null
        ? props
        : {
            ...view,
            earlier: view.earlier !== null,
            onLoadEarlier: jump.loadEarlier,
          },
  };
}

// Load earlier messages at the top of the transcript while the runner has older turns; it reads
// Loading earlier messages… while they come, and the transcript keeps the reader's place. A
// failure says why above it, and the button reads Try again. The button stays put while loading,
// so keyboard focus stays on it; once the first turn is reached it goes, and focus moves to the
// transcript.
function LoadEarlier({
  earlier,
  loadingEarlier,
  earlierError,
  onLoadEarlier,
  transcript,
}: Pick<
  ChatPaneProps,
  "earlier" | "loadingEarlier" | "earlierError" | "onLoadEarlier"
> & {
  transcript: RefObject<HTMLElement | null>;
}) {
  const hadFocus = useRef(false);
  useEffect(() => {
    if (earlier || !hadFocus.current) return;
    hadFocus.current = false;
    if (document.activeElement === document.body) transcript.current?.focus();
  }, [earlier, transcript]);

  if (!earlier) return null;
  return (
    <div className={`${column} grid justify-items-center gap-2 py-2`}>
      {earlierError && (
        <Problem title="chat.loadEarlierFailed" reason={earlierError} />
      )}
      <button
        type="button"
        aria-disabled={loadingEarlier}
        onFocus={() => {
          hadFocus.current = true;
        }}
        onClick={() => !loadingEarlier && onLoadEarlier()}
        className="control inline-flex h-8 items-center gap-2 rounded-lg border border-line-strong bg-card px-3 font-medium hover:bg-hover aria-disabled:text-fg-2 aria-disabled:hover:bg-card"
      >
        {loadingEarlier && <Spinner />}
        {t(
          loadingEarlier
            ? "chat.loadingEarlier"
            : earlierError
              ? "runner.tryAgain"
              : "chat.loadEarlier",
        )}
      </button>
    </div>
  );
}

// A message the transcript does not show as a turn yet: the member's words, then what became of
// the send when it needs the member. An unanswered send offers Retry delivery, which repeats the
// same submission; a send that was not sent says why and offers its text back. While it is on its
// way, the status row under it says so; the agent's message comes with its first content.
function PendingGroup({
  pending,
  layout,
  draft,
  connection,
  onRetryDelivery,
  onRestore,
  onEdit,
  onReadFile,
  reply,
}: {
  pending: PendingSend;
  /** Its day divider and grouping, as the turn it becomes will have them. */
  layout: { day: string | null; grouped: boolean };
  draft: string;
  connection: Connection;
  onRetryDelivery: () => void;
  onRestore: (text: string, replace: boolean) => void;
  onEdit: () => void;
  onReadFile: (fileId: string) => Promise<FileRead>;
  /** The agent's message to come, with its placeholder, while the send is on its way. */
  reply: ReactNode;
}) {
  const member = useMemberSender();
  return (
    <>
      {layout.day && <Divider label={layout.day} />}
      <Message sender={member} at={pending.sentAt} grouped={layout.grouped}>
        <div className="grid gap-1.5">
          <UserMessage
            text={pending.text}
            attachments={pending.files.length > 0 ? pending.files : undefined}
            forwarded={pending.forwarded ?? undefined}
            at={pending.sentAt}
            onReadFile={onReadFile}
          />
          {pending.state === "unconfirmed" && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-fg-2 text-small">
              <span>
                <span className="font-medium">{t("send.unconfirmed")}</span>{" "}
                {t("send.retryHint")}
              </span>
              <button
                type="button"
                aria-disabled={connection !== "ready"}
                onClick={() => connection === "ready" && onRetryDelivery()}
                className={turnAction}
              >
                <RestoreIcon />
                {t("send.retryDelivery")}
              </button>
            </div>
          )}
          {pending.state === "notSent" && (
            <div className="grid justify-items-start gap-1 text-small">
              <Problem
                title="send.notSent"
                reason={
                  pending.errorCode === null
                    ? "host.notConnected"
                    : requestErrorKey(pending.errorCode, "send")
                }
              />
              {/* A forward goes back to no message box: it is forwarded again from its message. */}
              {pending.forwarded ? null : draft === pending.draft ? (
                <button type="button" onClick={onEdit} className={turnAction}>
                  {t("send.editDraft")}
                </button>
              ) : (
                <RecoverPrompt
                  label="send.restorePrompt"
                  text={pending.draft}
                  hasDraft={draft.trim() !== ""}
                  onRestore={onRestore}
                />
              )}
            </div>
          )}
        </div>
      </Message>
      {reply}
    </>
  );
}

// The chat is the window's main part; the thread beside it is a part of its own, named so. The
// column's side padding, which the transcript's rows and the composer share, is 24 px, 12 px below
// a 560 px conversation, and 16 px in the thread pane.
function regionOf({ pane }: ChatPaneProps) {
  return pane
    ? {
        Root: "aside" as const,
        rootLabel: t("thread.title"),
        transcriptLabel: t("thread.transcript"),
        columnPad: "[--column-pad:16px]",
        tabs: ["messages", "background"] as ChatTab[],
      }
    : {
        Root: "main" as const,
        rootLabel: undefined,
        transcriptLabel: t("chat.transcript"),
        columnPad: "[--column-pad:24px] @max-[560px]:[--column-pad:12px]",
        tabs: ["messages", "threads", "background"] as ChatTab[],
      };
}

// What the empty message box says, as Slack's: Message and the agent's name in its chat,
// Reply… in a thread, Message in New message before an agent is chosen.
function placeholderOf({ pane, agent, newMessage }: ChatPaneProps): string {
  if (pane) return t("thread.placeholder");
  if (newMessage && !newMessage.selected) return t("composer.placeholderNone");
  return t("composer.placeholder", { name: agent.agent.name });
}

// The message a thread hangs on, at the top of its pane as the chat shows it, with how many
// replies follow; nothing in a chat, or while the chat has not loaded that message. The member's
// own can be copied, used again and deleted from its toolbar, an agent's copied; a system line, as the chat
// draws it (`systemLineOf`), copied.
function ParentMessage({
  pane,
  thread,
  sender,
  onReadFile,
  day,
  onUseAgain,
}: ChatPaneProps & {
  sender: Sender;
  /** The first reply's day, when another than the message's (`repliesDay`). */
  day: string | null;
  onUseAgain: UseAgain | undefined;
}) {
  const member = useMemberSender();
  const item = pane?.parent;
  const menu = useMessageMenu(
    item?.id ?? "",
    async () => (item && pane ? pane.onDeleteParent(item.id) : null),
    undefined,
    againOf(item, onUseAgain),
  );
  if (!item) return null;
  const divider = (
    <div className={`${column} py-2`}>
      <RepliesDivider thread={thread} day={day} />
    </div>
  );
  if (item.type !== "userMessage" && item.type !== "agentMessage") {
    const { icon, words } = pane?.line ?? { icon: null, words: "" };
    return (
      <>
        <SystemLine
          icon={icon}
          at={item.at}
          toolbar={
            <CopyButton
              label={t("message.copy")}
              text={words}
              toolbar
              shortcut={actionKeys.copy}
            />
          }
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">{words}</span>
        </SystemLine>
        {divider}
      </>
    );
  }
  const mine = item.type === "userMessage";
  return (
    <>
      <Message
        sender={mine ? member : sender}
        menu={mine && !item.deleted ? menu.items : undefined}
        toolbar={
          !(mine && item.deleted) && (
            <>
              <CopyButton
                label={t("message.copy")}
                text={item.text}
                toolbar
                shortcut={actionKeys.copy}
              />
              {mine && menu.button}
            </>
          )
        }
      >
        <div data-message={item.id}>
          {mine ? (
            <ParentText item={item} onReadFile={onReadFile} />
          ) : item.routine ? (
            <RunSummary
              id={item.id}
              name={item.routine.name}
              text={item.text}
              manual={item.routine.manual}
            />
          ) : (
            <Markdown text={item.text} />
          )}
        </div>
      </Message>
      {menu.dialog}
      {divider}
    </>
  );
}

/**
 * A routine's run thread's head, on every run thread: the routine's name and the run's
 * time, and how it started when the schedule did not start it; a quiet run's thread, on no message,
 * has nothing else on top.
 */
function RunHeader({
  thread,
  run,
  onItsOwn,
}: {
  thread: Thread;
  run: NonNullable<Thread["run"]>;
  /** A quiet run's thread, on no message: its head takes the day's divider over it. */
  onItsOwn: boolean;
}) {
  const how = t(
    run.manual === "test"
      ? "routines.startedTest"
      : run.manual === "runNow"
        ? "routines.startedRunNow"
        : "routines.startedSchedule",
  );
  return (
    <div className={onItsOwn ? "pt-3" : `${column} pt-3`}>
      {onItsOwn && <Divider label={dayLabel(run.at, Date.now())} />}
      <div className={onItsOwn ? column : undefined}>
        <p className={quietLine}>
          <RoutineIcon />
          <span className="font-medium text-fg">{thread.title}</span>
          <span>
            · {how},{" "}
            {new Date(run.at).toLocaleString(undefined, {
              weekday: "short",
              day: "numeric",
              month: "short",
              hour: "numeric",
              minute: "2-digit",
            })}
          </span>
        </p>
      </div>
    </div>
  );
}

/** The member's own message a thread hangs on, or that it was deleted. */
function ParentText({
  item,
  onReadFile,
}: {
  item: Extract<Item, { type: "userMessage" }>;
  onReadFile: ChatPaneProps["onReadFile"];
}) {
  return item.deleted ? (
    <DeletedMessage />
  ) : (
    <UserMessage
      text={item.text}
      file={item.file}
      attachments={item.attachments}
      onReadFile={onReadFile}
    />
  );
}

/** Why the last Send did not leave, until a send does. */
function SendError({ error }: { error: MessageKey | null }) {
  if (error === null) return null;
  return (
    <div className="mt-2">
      <Problem title="send.notSent" reason={error} />
    </div>
  );
}

/** A row of the transcript that is not a message: in the column, without the hover fill. */
const column = "w-full px-(--column-pad)";
/**
 * The transcript's rows before its turns, each keyed: a chat's starter choices while it is empty, a
 * thread's parent message, the loading line and Load earlier messages, which stays a row while it
 * shows nothing so it can give focus back once the first turn is reached.
 */
function headRows(
  props: ChatPaneProps,
  {
    empty,
    sender,
    day,
    ready,
    earlier,
    onChoose,
    onUseAgain,
  }: {
    /** The chat has nothing in it yet. */
    empty: boolean;
    sender: Sender;
    /** The first reply's day under a thread's message, when another than the message's. */
    day: string | null;
    ready: boolean;
    earlier: ComponentProps<typeof LoadEarlier>;
    onChoose: (text: string) => void;
    /** Use again on the member's message on top; none in an archived chat. */
    onUseAgain: UseAgain | undefined;
  },
): ReactElement[] {
  const loading =
    props.thread !== null && props.turns === null && props.pending === null;
  return [
    ...(empty && !props.agent.agent.archived
      ? [
          <div key="starters" className={`${column} pt-2`}>
            <Starters
              agent={props.agent.agent}
              draft={props.draft}
              ready={ready}
              onChoose={onChoose}
            />
          </div>,
        ]
      : []),
    ...(props.pane && props.thread?.run
      ? [
          <RunHeader
            key="run"
            thread={props.thread}
            run={props.thread.run}
            onItsOwn={!props.pane.parent}
          />,
        ]
      : []),
    ...(props.pane?.parent
      ? [
          <ParentMessage
            key="parent"
            {...props}
            sender={sender}
            day={day}
            onUseAgain={onUseAgain}
          />,
        ]
      : []),
    ...(loading
      ? [
          <p
            key="loading"
            className={`${column} flex items-center gap-2 py-2 text-fg-2`}
          >
            <Spinner />
            {t("chat.loading")}
          </p>,
        ]
      : []),
    <LoadEarlier key="earlier" {...earlier} />,
  ];
}

/**
 * The turns the transcript shows, none in New message without a recipient, and the message on its
 * way, none while a match's page stands in for the latest turns.
 */
function shownRows(
  unaddressed: boolean,
  laidOut: Turn[] | null,
  view: TurnWindow | null,
  pending: PendingSend | null,
) {
  return {
    turnRows: (unaddressed ? null : laidOut) ?? [],
    sending: view === null ? pending : null,
  };
}

/**
 * Renders the transcript's row `key` at `index`: one of `head`, a turn of `turns`, or the message
 * on its way (`useRows` keys them).
 */
function rowsOf({
  head,
  turns,
  streamed,
  pending,
  pendingRow,
  layout,
  marks,
  hasDraft,
  props,
}: {
  head: ReactElement[];
  turns: Turn[];
  streamed: OpenThread["streamed"];
  pending: PendingSend | null;
  pendingRow: (pending: PendingSend) => ReactElement;
  layout: { day: string | null; grouped: boolean }[];
  marks: (WakeMark | null)[];
  hasDraft: boolean;
  props: Pick<
    ComponentProps<typeof TurnRow>,
    "onRetryPrompt" | "onUseAgain" | "onReadFile" | "agent" | "target"
  > & {
    unreadFrom: string | null | undefined;
    /** Load earlier messages shows above the first turn. */
    earlier: boolean;
  };
}) {
  const { earlier, ...shared } = props;
  return (key: string, index: number): ReactElement => {
    const at = index - head.length;
    const laid = turns[at];
    if (!laid) return head[index] ?? pendingRow(pending as PendingSend);
    const turn = shownTurn(streamed, laid);
    return (
      <TurnRow
        key={key}
        {...shared}
        layout={layout[at] ?? noLayout}
        mark={marks[at] ?? null}
        turn={turn}
        // Under the message on top the replies divider already says where the replies start, so
        // the thread's first reply takes no New line of its own.
        unreadFrom={turn.id === props.unreadFrom && (at > 0 || earlier)}
        // The draft only to the turns it concerns (one that did not complete, which offers Retry
        // prompt), so a keystroke or a send does not render every turn of a long chat.
        hasDraft={hasDraft && turn.status !== "completed"}
      />
    );
  };
}

/**
 * A turn's row: its day's divider, the marker of a wake before it, and the turn, which re-renders
 * only when its own props change, so a settled turn's stay the same while a reply streams into the
 * latest.
 */
function TurnRow({
  layout: { day, grouped },
  mark,
  target,
  ...props
}: Omit<ComponentProps<typeof TurnGroup>, "grouped" | "reveal"> & {
  layout: { day: string | null; grouped: boolean };
  mark: WakeMark | null;
  /** The search's match, revealed in its own turn. */
  target: JumpTarget | null;
}) {
  return (
    <>
      {day && <Divider label={day} />}
      {mark && <WakeMarker mark={mark} agent={props.agent} />}
      <TurnGroup
        {...props}
        grouped={grouped}
        reveal={target?.turnId === props.turn.id ? target : undefined}
      />
    </>
  );
}

/** The room above the transcript's first row (`pt-8`), which its floating toolbar takes. */
const listStart = 32;

/**
 * Whether `turns` has earlier turns put before the first of the last render's, as Load earlier
 * messages does, so the transcript keeps the reader's place from its end (virtua's `shift`).
 */
function usePrepended(turns: Turn[]): boolean {
  const first = useRef(turns[0]?.id);
  const id = turns[0]?.id;
  const prepended =
    first.current !== undefined &&
    id !== first.current &&
    turns.some((turn) => turn.id === first.current);
  useLayoutEffect(() => {
    first.current = id;
  });
  return prepended;
}

const noLayout = { day: null, grouped: false };

/**
 * While a mouse button is held down in the transcript, as when selecting text, the messages'
 * toolbars do not show, so a drag across messages selects as without them.
 */
function selecting(event: PointerEvent<HTMLElement>) {
  if (!startsSelection(event)) return;
  const transcript = event.currentTarget;
  transcript.dataset.selecting = "";
  window.addEventListener(
    "pointerup",
    () => delete transcript.dataset.selecting,
    { once: true },
  );
}

// What the agent is doing shows as its reply's placeholder (`WorkingPlaceholder`), where its first
// words will appear; a polite live region under the composer (`StatusAnnouncement`) announces each
// change once, and how the turn ended; the ticking time is not announced.
/**
 * When each submission of this window started working, as the status row counts it: the send's
 * own time, which the host's turn would not keep. One number per send of the session.
 */
const origins = new Map<string, number>();

/**
 * How long the agent has worked, ticking each second, in a width that fits up to "59m 59s";
 * outside the live region, so a screen reader reads it when asked and is not told each tick.
 */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span className="min-w-[9ch] flex-none text-fg-3 tabular-nums">
      <span aria-hidden="true">· </span>
      {duration(now - since)}
    </span>
  );
}

function WorkingPlaceholder({
  status,
  activity,
  name,
  pending,
  active,
}: {
  status: MessageKey;
  /** What the agent is doing now, as its running tool's line names it; null for working. */
  activity: string | null;
  /** The agent's, for the statuses that name it. */
  name: string;
  pending: PendingSend | null;
  /** The turn running, as the composer finds it (`runningTurn`). */
  active: Turn | undefined;
}) {
  // Working since the send, by the window's clock, or since the turn started for one sent
  // elsewhere or a wake, by the host's: one origin per submission, kept as the send becomes its
  // turn and across a switch of chats (`origins`), so the time never jumps (code review).
  const working =
    status === "turn.agentWorking"
      ? (pending?.submissionId ?? active?.submissionId ?? null)
      : null;
  if (working !== null && !origins.has(working))
    origins.set(working, pending?.sentAt ?? active?.startedAt ?? Date.now());
  const since = working === null ? undefined : origins.get(working);
  const words =
    status === "turn.agentWorking"
      ? (activity ?? t("turn.working"))
      : t(status, { name });
  return (
    // As Grok Bot's: three dots that pulse in turn, then the words with a light band sweeping
    // across them, in the reply's text where its first words will appear. Only running things
    // move: with reduced motion both stand still, and the words take the line's height so the
    // first words take its place without a shift.
    <div
      data-reply-placeholder
      aria-hidden="true"
      className="flex min-w-0 items-center gap-2 text-body text-fg-2"
    >
      <span className="flex flex-none gap-1">
        {[0, 1, 2].map((dot) => (
          <span
            key={dot}
            style={{ animationDelay: `${dot * 160}ms` }}
            className="size-1.5 rounded-full bg-fg-3 motion-safe:animate-working-dot"
          />
        ))}
      </span>
      <span
        className={`min-w-0 truncate ${since === undefined ? "" : "motion-safe:animate-shimmer motion-safe:bg-clip-text motion-safe:text-transparent motion-safe:[background-image:linear-gradient(90deg,var(--color-fg-2)_40%,var(--color-fg)_50%,var(--color-fg-2)_60%)] motion-safe:[background-size:250%_100%]"}`}
      >
        {words}
      </span>
      {since !== undefined && (
        <span className="text-small">
          <Elapsed since={since} />
        </span>
      )}
    </div>
  );
}

function StatusAnnouncement({
  status,
  name,
  threadId,
  turns,
  pending,
}: {
  status: MessageKey | null;
  /** The agent's, which the status names. */
  name: string;
  threadId: string | null;
  turns: Turn[] | null;
  pending: PendingSend | null;
}) {
  const [announcement, setAnnouncement] = useState("");
  // The submission whose outcome is announced when its turn ends: the send or turn underway.
  const awaited = useRef<string | null>(null);
  const announcedIn = useRef(threadId);
  const last = turns?.at(-1);
  const ended = last ? outcomeLabel(last) : null;
  const underway =
    pending?.submissionId ?? (last && !ended ? last.submissionId : null);

  useEffect(() => {
    // Another chat starts silent: an outcome announced in the last one is not this chat's. A new
    // chat keeps waiting when it opens as its thread, which can happen after its reply has ended;
    // when the user opened another chat instead, that chat's turns carry other submissions.
    if (announcedIn.current !== threadId) {
      if (announcedIn.current !== null) awaited.current = null;
      announcedIn.current = threadId;
      setAnnouncement("");
    }
    if (status !== null) {
      setAnnouncement(t(status, { name }));
      awaited.current = underway;
    } else if (ended && last?.submissionId === awaited.current) {
      setAnnouncement(t(ended));
      awaited.current = null;
    }
  }, [status, name, threadId, ended, underway, last?.submissionId]);

  // A routine's run that the window saw working is announced as it takes its result.
  const working = useRef(new Set<string>());
  useEffect(() => {
    for (const { item, name: routine } of runSummaries(turns))
      if (item.text === "") working.current.add(item.id);
      else if (working.current.delete(item.id))
        setAnnouncement(
          t("routines.announce", { name: routine, result: item.text }),
        );
  }, [turns]);

  return (
    <span role="status" className="sr-only">
      {announcement}
    </span>
  );
}

/** The routines' run summaries the chat shows among its newest turns. */
function runSummaries(turns: Turn[] | null) {
  return (turns ?? [])
    .slice(-20)
    .flatMap(({ items }) =>
      items.flatMap((item) =>
        item.type === "agentMessage" && item.routine
          ? [{ item, name: item.routine.name }]
          : [],
      ),
    );
}
