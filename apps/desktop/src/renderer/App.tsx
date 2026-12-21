import {
  type Activity,
  type Agent,
  type ClientParams,
  errorCodes,
  type ForwardedMessage,
  type Language,
  type McpServerProposal,
  type RequestAnswer,
  type RoutineRun,
  type Thread,
} from "@yourterms/protocol";
import {
  Component,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { AppBuild } from "../preload/bridge.ts";
import { AddServerDialog } from "./agent/AddServerDialog.tsx";
import { AgentMenu, type AgentMenuTab } from "./agent/AgentMenu.tsx";
import { LearningContext } from "./agent/LearningHistory.tsx";
import {
  agentsMark,
  arrange,
  type ListedAgent,
  nextColor,
  primaryAgent,
  readNow,
  type Seen,
  type Shown,
} from "./agents.ts";
import { ConnectionBanner } from "./ConnectionBanner.tsx";
import {
  addressDraft,
  backgroundWork,
  bindThreadDraft,
  Conversation,
  focusBack,
  forwardAgain,
  readFile,
  startDraft,
  toLineOf,
  unaddressedDraft,
} from "./Conversation.tsx";
import { ShareFile } from "./chat/Files.tsx";
import { useFind } from "./chat/Find.tsx";
import {
  type Destination,
  ForwardDialog,
  type ForwardFrom,
  type Forwarding,
  ViewOriginal,
} from "./chat/Forward.tsx";
import type { UserItem } from "./chat/Turn.tsx";
import type { JumpRequest, JumpTarget } from "./chat/useJump.ts";
import { landAtEnd } from "./chat/useTail.ts";
import { draftKey } from "./drafts.ts";
import { HostAddress } from "./HostAddress.tsx";
import { primaryButton } from "./look.ts";
import { type MessageKey, requestErrorKey, t } from "./messages.ts";
import { useProfile } from "./profile.ts";
import { ProfileMenu, Rail, type View } from "./Rail.tsx";
import { syncedHeader } from "./runner/projection.ts";
import { agentMenu, host, useAgentMenu, useStore } from "./runner/runner.ts";
import type { SubmissionStatus } from "./runner/sends.ts";
import {
  languageKey,
  type RunnerState,
  type RunnerStore,
  savedLanguage,
} from "./runner/store.ts";
import { SearchDialog } from "./SearchDialog.tsx";
import { type Nav, Shell } from "./Shell.tsx";
import { clampWidth, Splitter, savedWidth } from "./Splitter.tsx";
import {
  Settings,
  type SettingsProps,
  type SettingsSection,
} from "./settings/Settings.tsx";
import { openedNow, type RowAction } from "./sidebar/Activity.tsx";
import { AgentDialog, type AgentLooks } from "./sidebar/AgentDialog.tsx";
import { AgentsSidebar } from "./sidebar/AgentsSidebar.tsx";
import { TopBar, useMenuCommands } from "./TopBar.tsx";
import { UpdateAnnouncer, UpdateIcon, UpdateQuestion } from "./UpdateIcon.tsx";
import { usePane } from "./usePane.ts";
import { useStable } from "./useStable.ts";
import { FileViewerHost } from "./viewer/FileViewer.tsx";
import { type SentFile, viewer } from "./viewer/store.ts";

declare global {
  interface Window {
    /** The build the app runs, exposed by src/preload/preload.ts. */
    build: AppBuild;
  }
}

// The window: the agent host's address first when the app has none, or when the member changes
// it; then the agents and the chat of the one shown.
export function App() {
  const connection = useStore(host, (s) => s.connection);
  const [address, setAddress] = useState<string | null>(null);
  useEffect(() => {
    void window.host.address().then(setAddress);
  }, []);
  // A main process that runs another build than this page may not answer it (README: The build
  // stamp), so the window offers Restart in place of what it cannot show.
  const [otherBuild, setOtherBuild] = useState(false);
  useEffect(() => {
    void window.build.current().then((current) => setOtherBuild(!current));
  }, []);
  // The assistant's language, one choice for the whole app.
  const [language, setLanguage] = useState(() => savedLanguage(localStorage));
  function chooseLanguage(next: Language | null) {
    setLanguage(next);
    localStorage.setItem(languageKey, next ?? "");
    host.languageChanged();
  }
  const noAddress =
    connection.state === "unavailable" && connection.reason === "noAddress";

  async function saveAddress(text: string): Promise<boolean> {
    if (!(await window.host.setAddress(text))) return false;
    setAddress(await window.host.address());
    return true;
  }

  if (otherBuild)
    return (
      <BareWindow>
        <Notice
          title="updated.title"
          description="updated.description"
          action="updated.restart"
          onAction={() => window.build.restart()}
        />
      </BareWindow>
    );
  if (noAddress)
    return (
      <BareWindow>
        <HostAddress onSave={saveAddress} />
      </BareWindow>
    );
  return (
    <Failed>
      <AgentsView
        address={address}
        onSaveAddress={saveAddress}
        language={language}
        onLanguage={chooseLanguage}
      />
    </Failed>
  );
}

// The window with only its top bar, so it can still be moved and its menu opened: the first
// screen, and the window after a failure.
function BareWindow({ children }: { children: ReactNode }) {
  return (
    <div className="workspace-frame flex h-screen flex-col">
      <TopBar toggle={null} address={null} onSearch={null} />
      <div className="mx-1 mb-1 min-h-0 flex-1 rounded-xl bg-window ring-1 ring-fg/5">
        {children}
      </div>
    </div>
  );
}

// An error while the agents view renders shows a plain message with Reload, as Slack and VS Code
// do, instead of a blank window (main.tsx reports the error).
class Failed extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <BareWindow>
        <Notice
          title="failed.title"
          description="failed.description"
          action="failed.reload"
          onAction={() => location.reload()}
        />
      </BareWindow>
    );
  }
}

// What the window says in place of its view when it cannot show it, with the one way on.
function Notice({
  title,
  description,
  action,
  onAction,
}: {
  title: MessageKey;
  description: MessageKey;
  action: MessageKey;
  onAction: () => void;
}) {
  return (
    <main className="grid h-full place-items-center p-6">
      <div role="alert" className="grid w-[min(420px,100%)] gap-4">
        <div className="grid gap-1">
          <h1 className="title">{t(title)}</h1>
          <p className="text-fg-2 text-prose">{t(description)}</p>
        </div>
        <button
          type="button"
          onClick={onAction}
          className={`${primaryButton} justify-self-start`}
        >
          {t(action)}
        </button>
      </div>
    </main>
  );
}

// The agents and the chat of the one shown: the member's choice, else the primary agent, so the
// app opens on the primary agent's chat. Opening an agent opens its one chat, and a
// send goes to it. New message (its button or Ctrl+N) shows the To: field on the primary agent;
// choosing another shows that agent's chat at once, and a send closes New message there. A thread
// on one of the chat's messages opens in a pane beside it, with the message on top; in a
// narrow window the pane takes the chat's place until it is closed, which every way to an agent's
// chat does first (`show`).
function AgentsView({
  address,
  onSaveAddress,
  language,
  onLanguage,
}: {
  address: string | null;
  onSaveAddress: (text: string) => Promise<boolean>;
  language: Language | null;
  onLanguage: (language: Language | null) => void;
}) {
  const store = host;
  const state = useStore(store, (s) => s);
  const { connection, runnerId, threads } = state;
  // The agents to find one among; none is found while the host has not listed them, and what
  // shows the list itself tells that apart from a host with none (`state.agents` is null).
  const agents = state.agents ?? [];
  const ready = connection.state === "ready";
  const heading = useRef<HTMLHeadingElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const paneHeading = useRef<HTMLHeadingElement>(null);
  const paneEditor = useRef<HTMLTextAreaElement>(null);
  // The agent open last, as the window shows it again after a restart, an update's included.
  const [chosenId, setChosenId] = useState(() =>
    localStorage.getItem(openAgentKey),
  );
  // The list's rows, worked out once per change of the agents or the thread list (not for a
  // streamed reply), for the sidebar, the primary agent and New message's recipients.
  const rows = useMemo(() => arrange(agents, threads), [agents, threads]);
  // The agents not archived, for New message, Settings and the rail's count, likewise.
  const recipientList = useMemo(() => recipientRows(rows), [rows]);
  const agentsWaiting = useMemo(
    () => agentsMark(recipientList),
    [recipientList],
  );

  const selected =
    agents.find((other) => other.id === chosenId) ?? primaryAgent(agents, rows);
  // New message goes to any agent that is not archived, hidden ones too.
  const recipients = useMemo(
    () => recipientList.map((row) => row.agent),
    [recipientList],
  );
  const { composing, setComposing, newMessage, toLine, onSent } = useNewMessage(
    {
      agents,
      rows,
      agent: selected,
      recipients,
      runnerId,
      show,
      editor,
    },
  );
  // Keep the last selection for Close. With To empty, no chat is shown or read,
  // and none of its messages or actions belong to this draft.
  const agent = composing === "none" ? null : selected;
  const threadId = agent?.chatId ?? null;
  const thread =
    state.open[threadId ?? ""]?.thread ??
    threads.find((other) => other.id === threadId) ??
    null;

  const panes = usePane(state, store, threadId, paneEditor, bindThreadDraft);
  const { shownPane, paneThreadId } = panes;
  const narrow = useSyncExternalStore(subscribeSplit, () => splitWidth.matches);

  // Opening an agent opens its chat, and a thread its pane beside it.
  useEffect(() => {
    if (threadId !== null) store.openThread(threadId, paneThreadId);
    if (paneThreadId !== null) store.openThread(paneThreadId, threadId);
  }, [threadId, paneThreadId]);

  // A turn counts as seen ending only in a conversation that shows: the chat on its Messages tab,
  // unless the thread pane covers it, and the thread in the pane (code review: a chat reply that
  // ended behind Threads read the agent).
  const chatCovered = narrow && shownPane !== null;
  const setMessagesShown = useReads(store, state, {
    ready,
    agent,
    thread,
    threadId,
    paneThreadId,
    chatCovered,
  });
  // The rail's choice, the Activity list's scroll and the row last opened outlive the narrow
  // window's drawer, which unmounts the list as it closes.
  const [view, setView] = useState<View>("agents");
  const activityScroll = useRef(0);
  const [openedRow, setOpenedRow] = useState<number | null>(null);

  // Shows the agent's chat: every way there (a row, New message, a search result, an Activity row)
  // closes the thread pane first, which in a narrow window would cover it, and closes New message,
  // which New message and its To: field open again after it.
  function show(agentId: string) {
    setChosenId(agentId);
    localStorage.setItem(openAgentKey, agentId);
    panes.close();
    setComposing(null);
  }
  const { jumpTo, findParts, findBar } = useJumps(store, state, {
    agents,
    agent,
    panes,
  });

  // A row, a forwarded message or a run opens at its source, without a search term.
  function showSource(
    agentId: string,
    threadId: string,
    turnId: string,
    itemId = turnId,
  ) {
    jumpTo({ threadId, turnId, itemId, words: [], wash: true }, agentId);
  }
  // The sidebar is memoized, so a streaming reply, which re-renders this view every frame,
  // leaves it alone: its callbacks keep their identity (`useStable`) and reach the shell's
  // current `nav` through this ref, which the sidebar's render sets.
  const sidebarNav = useRef<Nav | undefined>(undefined);
  const newAgent = useNewAgent(
    agents,
    ready,
    async (looks) => {
      const created = await store.createAgent(looks);
      if (typeof created === "string") return created;
      show(created.id);
      return null;
    },
    editor,
  );
  const settings = useSettings({
    language,
    onLanguage,
    agents: whenListed(state.agents, recipientList),
    models: state.models,
    aliases: state.aliases,
    onAlias: store.alias,
    onRetirements: store.retirements,
    modelsVerified: state.modelsVerified,
    onUpdateAgent: store.updateAgent,
    onSetModelsShown: store.setModelsShown,
    providers: state.providers,
    onSetModelKey: store.setModelKey,
    connection,
    address,
    onSaveAddress,
    onReconnect: store.reconnect,
  });
  // The application menu's commands; File › New agent… waits as New agent does.
  useEffect(
    () => window.appMenu.setItem("newAgent", { enabled: ready }),
    [ready],
  );
  useMenuCommands({
    newMessage: () => newMessage(sidebarNav.current),
    newAgent: () => newAgent.open(),
    settings: () => settings.open(),
  });
  const sidebarHandlers = {
    onNewMessage: useStable(() => newMessage(sidebarNav.current)),
    onSelectAgent: useStable((agentId: string) => {
      // Choosing the agent already shown opens it again, which acknowledges a failure.
      if (agentId === agent?.id && agent.failed) store.openAgent(agentId);
      show(agentId);
      setOpenedRow(null);
      sidebarNav.current?.dismiss(() => heading.current?.focus());
    }),
    onNewAgent: useStable(() => newAgent.open()),
    onUpdateAgent: store.updateAgent,
    // A row opens its chat at the reply, card or work it names, or its thread in the pane beside
    // the chat there (as a search match does), and reads it, also when that conversation already
    // shows; focus goes to the conversation it opened.
    onOpenActivity: useStable((row: Activity) => {
      show(row.agentId);
      setOpenedRow(row.id);
      if (row.turnId === null || row.itemId === null) {
        openRowDetails(store, agentParts.openMenu, row);
        return;
      }
      const inChat =
        agents.find(({ id }) => id === row.agentId)?.chatId === row.threadId;
      showSource(row.agentId, row.threadId, row.turnId, row.itemId);
      // A thread the pane has yet to load is read once its header is in (`visible`), so its New
      // line comes first.
      if (inChat || syncedHeader(state.open[row.threadId]))
        store.readActivity(row.threadId);
      sidebarNav.current?.dismiss(() =>
        (inChat ? heading : paneHeading).current?.focus(),
      );
    }),
    onActivityAction: actOnRow,
    onReadAllActivity: useStable(() => store.readActivity(null)),
    onMoreActivity: store.loadMoreActivity,
  };
  // Forward message… and Share file…: once sent, the window shows the chat it went to, as Slack
  // opens the destination, with focus in its message box; View message opens a card's original.
  const forwarding = useForwarding(store, recipients, agents, {
    onSent: (agentId) => {
      viewer.close();
      show(agentId);
    },
    // Once the dialog has let go of focus, so its trap cannot take it back.
    onFocusSent: () => editor.current?.focus(),
    onView: (card) => {
      show(card.agent.id);
      showSource(card.agent.id, card.threadId, card.turnId, card.itemId);
    },
  });
  const agentParts = useAgentParts(
    store,
    state,
    agent,
    (from) => settings.open("models", from),
    forwarding.open,
    {
      // Start a message in the agent's chat, where focus goes as the details close.
      onDraft: (to, text) => {
        if (runnerId !== null) startDraft(runnerId, to.chatId, text);
        show(to.id);
        sidebarNav.current?.dismiss(() => editor.current?.focus());
        return editor;
      },
      // A run's line opens the routine's thread beside its chat at the run's turn, with focus on
      // the thread's heading.
      onOpenRun: (to, run) => {
        show(to.id);
        if (run.threadId !== null && run.turnId !== null)
          showSource(to.id, run.threadId, run.turnId);
        sidebarNav.current?.dismiss(() => paneHeading.current?.focus());
        return paneHeading;
      },
    },
  );
  // Search finds every agent, in the list's order.
  const allAgents = useMemo(
    () => [...rows.listed, ...rows.hidden, ...rows.archived],
    [rows],
  );
  const searchDialog = useSearchAcross(
    store,
    state,
    whenListed(state.agents, allAgents),
    {
      show,
      jumpTo,
      panes,
      heading,
      editor,
    },
  );

  return (
    <>
      {agentParts.dialogs}
      {newAgent.dialog}
      {settings.dialog}
      <UpdateQuestion />
      <UpdateAnnouncer />
      {forwarding.dialog}
      <ShareFile.Provider value={forwarding.share}>
        <FileViewerHost />
      </ShareFile.Provider>
      {searchDialog.dialog}
      <Shell
        shortcuts={{
          n: newMessage,
          k: searchDialog.open,
          ",": () => settings.open(),
        }}
        address={address}
        onSearch={searchDialog.open}
        waiting={agentsWaiting.waiting}
        rail={(nav) => (
          <Rail
            view={view}
            onView={(next) => {
              if (next === "agents") store.trimActivity();
              setView(next);
            }}
            agents={agentsWaiting}
            unreadActivity={state.activity.unread}
            close={nav.close}
            foot={
              <>
                <UpdateIcon />
                <ProfileMenu
                  onProfile={(from) => settings.open("profile", from)}
                  onSettings={(from) => settings.open(undefined, from)}
                />
              </>
            }
          />
        )}
        collapsible={view === "agents"}
        threadBeside={shownPane !== null && !narrow}
        banner={
          <ConnectionBanner
            connection={connection}
            onReconnect={store.reconnect}
            onOpenSettings={() =>
              settings.open(
                connection.state === "unavailable" &&
                  connection.reason === "appOutdated"
                  ? "updates"
                  : "host",
              )
            }
          />
        }
        list={(nav) => {
          sidebarNav.current = nav;
          return (
            <AgentsSidebar
              key={runnerId}
              runnerId={runnerId}
              agents={state.agents}
              groups={rows}
              selectedAgentId={agent?.id ?? null}
              composing={composing === "primary" || composing === "none"}
              connection={connection.state}
              onOpenAgentMenu={agentParts.openMenu}
              onDeleteAgent={store.deleteAgent}
              onResetChat={store.resetChat}
              activity={state.activity}
              view={view}
              collapsed={nav.collapsed}
              activityScroll={activityScroll}
              openedRow={openedRow}
              {...sidebarHandlers}
            />
          );
        }}
      >
        {() => (
          <ChatArea
            store={store}
            state={state}
            agent={selected}
            threadId={threadId}
            narrow={narrow}
            panes={panes}
            parts={agentParts}
            forwarding={forwarding}
            find={findParts}
            findBar={findBar}
            chatCovered={chatCovered}
            toLine={toLine}
            onSent={onSent}
            onMessagesShown={setMessagesShown}
            heading={heading}
            editor={editor}
            paneHeading={paneHeading}
            paneEditor={paneEditor}
          />
        )}
      </Shell>
    </>
  );
}

/**
 * What the member sees is read: the agent shown, and its turns that end as they show; and the
 * Activity rows of the conversations that come into view. Resolves the setter of whether the
 * chat's Messages tab shows, which its transcript does only there.
 */
function useReads(
  store: RunnerStore,
  state: RunnerState,
  {
    ready,
    agent,
    thread,
    threadId,
    paneThreadId,
    chatCovered,
  }: {
    ready: boolean;
    agent: Agent | null;
    thread: Thread | null;
    threadId: string | null;
    paneThreadId: string | null;
    chatCovered: boolean;
  },
) {
  // The host counts an agent read when the member shows it, and when a message arrives live
  // while the chat shows (`readNow`); a mark that came otherwise stays.
  const seen = useRef<Seen>({ agentId: null, shown: [], ended: false });
  // The chat's transcript shows only on its Messages tab, so a card or reply that arrives while
  // Threads or Background work is chosen stays unread until Messages shows (design review).
  const [messagesShown, setMessagesShown] = useState(true);
  const chatShown = !chatCovered && messagesShown;
  // Only the chat: a thread's turn ending beside it reads nothing of the chat.
  const conversations = shownOf(
    state.endedLive,
    chatShown ? thread : undefined,
  );
  const shownKey = conversations
    .map(
      ({ threadId: id, turnId, endedLive }) => `${id} ${turnId} ${endedLive}`,
    )
    .join();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the same list while its key holds
  const shownTurns = useMemo(() => conversations, [shownKey]);
  useEffect(() => {
    if (!ready) return;
    const next = readNow(seen.current, agent, shownTurns);
    seen.current = next.seen;
    if (agent && next.read === "open") store.openAgent(agent.id);
    if (agent && next.read === "read")
      void store.updateAgent(agent.id, { unread: false });
  }, [store, ready, agent, shownTurns]);

  // What the member sees: the chat, unless the thread pane covers it in a narrow window, and the
  // thread in the pane. A conversation that comes into view reads its Activity rows (unread
  // until opened); a row that arrives while it shows the store reads as it comes; one a reconnect
  // brought to what was already shown stays unread until the member opens it again, as an agent's
  // unread mark does.
  // The pane's thread counts once its header is in, so the pane takes its New line from the
  // host's `unreadFrom` before the read clears it.
  const paneReady =
    syncedHeader(paneThreadId ? state.open[paneThreadId] : undefined) !== null;
  const shown = useMemo(
    () => [
      ...(threadId !== null && chatShown ? [threadId] : []),
      ...(paneThreadId !== null ? [paneThreadId] : []),
    ],
    [threadId, chatShown, paneThreadId],
  );
  const visible = useMemo(
    () => shown.filter((id) => id !== paneThreadId || paneReady),
    [shown, paneThreadId, paneReady],
  );
  useEffect(() => store.showing(visible), [store, visible]);
  const opened = useRef<string[]>([]);
  const activityLoaded = state.activity.loaded;
  useEffect(() => {
    if (!ready || !activityLoaded) return;
    const next = openedNow(opened.current, shown, visible);
    for (const id of next.read) store.readActivity(id);
    opened.current = next.opened;
  }, [store, ready, activityLoaded, shown, visible]);
  return setMessagesShown;
}

/**
 * A sign-in's or a run failure's Activity row names no message: it opens the agent's details where
 * its cause is settled, Connections or the routine on Routines, and is read as it opens.
 */
function openRowDetails(
  store: RunnerStore,
  openMenu: ReturnType<typeof useAgentParts>["openMenu"],
  row: Activity,
): void {
  if (!row.read) store.readActivityRow(row.id);
  openMenu(
    row.agentId,
    row.kind === "signIn" ? "connections" : "routines",
    null,
    row.routine?.id,
  );
}

/**
 * An Activity row's action: Reconnect signs in to the server again, which settles the row; Pause
 * pauses the routine that keeps failing. Resolves why it did not happen, or null.
 */
function actOnRow(
  row: Activity,
  action: RowAction,
): Promise<MessageKey | null> {
  if (action === "reconnect" && row.serverId !== undefined)
    return agentMenu.signIn(row.agentId, row.serverId, "activity");
  if (action === "pause" && row.routine !== undefined)
    return agentMenu.pauseRoutine(row.routine.id, true);
  return Promise.resolve(null);
}

/**
 * The chat's search and the matches shown: one from it, from Search across agents or from an
 * Activity row shows in its agent's chat, or in a thread opened in the pane beside it. Resolves
 * `jumpTo`, which shows a match of an agent's, and what the chat and the pane take of the search.
 */
function useJumps(
  store: RunnerStore,
  state: RunnerState,
  {
    agents,
    agent,
    panes,
  }: {
    agents: Agent[];
    agent: Agent | null;
    panes: ReturnType<typeof usePane>;
  },
) {
  // The match the chat or the pane is to show, until it takes it (`onTaken`).
  const [jumpRequest, setJumpRequest] = useState<JumpRequest | null>(null);
  // A search match shows in its chat, or in a thread opened in the pane beside it.
  const showMatch = useStable((target: JumpTarget, agentId?: string) => {
    const chat = agents.find(({ id }) => id === (agentId ?? agent?.id))?.chatId;
    if (chat === target.threadId) panes.close();
    else if (chat !== undefined) panes.openThread(target.threadId, chat);
    setJumpRequest({ target });
  });
  // The chat's search: its bar shows under the chat's header, or the thread pane's where the pane
  // covers the chat, so it stays in view wherever its match is.
  const find = useFind({
    agentId: agent?.id ?? "",
    gone: state.gone,
    onSearch: store.searchMessages,
    onJump: (target) =>
      target === null ? setJumpRequest({ target: null }) : showMatch(target),
  });
  // A match from Search across agents or an Activity row closes the chat's search.
  function jumpTo(target: JumpTarget, agentId: string) {
    find.close();
    showMatch(target, agentId);
  }
  // The chat's and the pane's search: a match to show, a page of turns and the search's bar.
  const findParts = {
    request: jumpRequest,
    onTaken: () => setJumpRequest(null),
    onLoadTurns: store.loadTurns,
    onOpen: find.show,
    onShow: (target: JumpTarget) => setJumpRequest({ target }),
    onSource: showMatch,
  };
  const findBar = find.open ? find.bar : null;
  return { jumpTo, findParts, findBar };
}

/**
 * Search across agents (`SearchDialog`): `open` opens it, from Ctrl+K or the top bar, and `dialog`
 * is the dialog. What it opens shows as a row, a match or a thread does, by `show`, `jumpTo` and
 * the pane; Cancel gives focus back to where it was.
 */
function useSearchAcross(
  store: RunnerStore,
  state: RunnerState,
  agents: ListedAgent[] | null,
  {
    show,
    jumpTo,
    panes,
    heading,
    editor,
  }: {
    show: (agentId: string) => void;
    jumpTo: (target: JumpTarget, agentId: string) => void;
    panes: ReturnType<typeof usePane>;
    heading: RefObject<HTMLHeadingElement | null>;
    editor: RefObject<HTMLTextAreaElement | null>;
  },
) {
  // Whether it is open, and where focus was when it opened.
  const [searching, setSearching] = useState(false);
  const opener = useRef<Element | null>(null);
  // Search across agents, from Ctrl+K or the top bar, closing the drawer; the dialog takes focus.
  const open = useStable((nav?: Nav) => {
    opener.current = document.activeElement;
    nav?.dismiss(() => {});
    setSearching(true);
  });
  return {
    open,
    dialog: (
      <SearchDialog
        open={searching}
        onOpenChange={setSearching}
        agents={agents}
        deleted={state.deleted}
        gone={state.gone}
        readies={state.readies}
        onSearch={store.searchMessages}
        onSearchThreads={store.searchThreads}
        onHeader={store.onHeader}
        onOpenAgent={(agentId) => {
          show(agentId);
          requestAnimationFrame(() => heading.current?.focus());
        }}
        onOpenMatch={(match, words) => {
          show(match.agentId);
          jumpTo({ ...match, words, wash: true }, match.agentId);
        }}
        onOpenThread={({ id, agentId, ownerChatId }) => {
          if (!ownerChatId) return;
          show(agentId);
          panes.openThread(id, ownerChatId, true);
        }}
        onCancel={() => focusBack(opener.current, editor.current)}
      />
    ),
  };
}

/**
 * The agent's chat, with the thread pane beside it or, in a narrow window, in its place (`Split`);
 * `NoAgent` while there is no agent to show.
 */
function ChatArea({
  store,
  state,
  agent,
  threadId,
  narrow,
  panes,
  parts: agentParts,
  forwarding,
  find: findParts,
  findBar,
  chatCovered,
  toLine,
  onSent,
  onMessagesShown: setMessagesShown,
  heading,
  editor,
  paneHeading,
  paneEditor,
}: {
  store: RunnerStore;
  state: RunnerState;
  agent: Agent | null;
  threadId: string | null;
  narrow: boolean;
  panes: ReturnType<typeof usePane>;
  parts: ReturnType<typeof useAgentParts>;
  forwarding: ReturnType<typeof useForwarding>;
  find: ReturnType<typeof useJumps>["findParts"];
  findBar: ReturnType<typeof useJumps>["findBar"];
  chatCovered: boolean;
  toLine: ReturnType<typeof toLineOf>;
  onSent: () => void;
  onMessagesShown: (shown: boolean) => void;
  heading: RefObject<HTMLHeadingElement | null>;
  editor: RefObject<HTMLTextAreaElement | null>;
  paneHeading: RefObject<HTMLHeadingElement | null>;
  paneEditor: RefObject<HTMLTextAreaElement | null>;
}) {
  const { shownPane, paneThreadId } = panes;
  const agentId = agent?.id;
  const ready = state.connection.state === "ready";
  const learning = useMemo(
    () => (agentId ? { agentId, ready, menu: agentMenu } : null),
    [agentId, ready],
  );
  return agent === null ? (
    <NoAgent
      loading={state.agents === null}
      noModel={
        state.connection.state === "ready" &&
        !state.connection.runner.modelReady
      }
    />
  ) : (
    <LearningContext.Provider value={learning}>
      <p role="status" className="sr-only">
        {panes.announcement}
      </p>
      <ShareFile.Provider value={forwarding.share}>
        <ViewOriginal.Provider value={forwarding.viewOriginal}>
          <Split
            narrow={narrow}
            pane={
              shownPane && (
                <Conversation
                  key={shownPane.key}
                  store={store}
                  state={state}
                  agent={agent}
                  threadId={paneThreadId}
                  draftId={paneThreadId ?? shownPane.key}
                  threads={panes.paneThreads}
                  parts={agentParts}
                  headingRef={paneHeading}
                  editorRef={paneEditor}
                  newMessage={null}
                  onSent={() => {}}
                  find={{
                    ...findParts,
                    bar: chatCovered ? findBar : null,
                  }}
                  pane={panes.paneOf(() => chatFocus(editor.current))}
                />
              )
            }
          >
            <Conversation
              key={agent.chatId}
              store={store}
              state={state}
              agent={agent}
              threadId={threadId}
              draftId={threadId ?? unaddressedDraft}
              parts={agentParts}
              headingRef={heading}
              editorRef={editor}
              newMessage={toLine}
              onSent={onSent}
              find={{ ...findParts, bar: chatCovered ? null : findBar }}
              threads={panes.threads}
              threadList={panes.threadList}
              onMessagesShown={setMessagesShown}
            />
          </Split>
        </ViewOriginal.Provider>
      </ShareFile.Provider>
    </LearningContext.Provider>
  );
}

/** New message's state, the action that opens it and its To: line while it is open. */
function useNewMessage({
  agents,
  rows,
  agent,
  recipients,
  runnerId,
  show,
  editor,
}: {
  agents: Agent[];
  rows: ReturnType<typeof arrange>;
  agent: Agent | null;
  recipients: Agent[];
  runnerId: string | null;
  show: (agentId: string) => void;
  editor: RefObject<HTMLTextAreaElement | null>;
}) {
  // New message: closed, open on the primary agent, open on an agent chosen in its To: field, or
  // open with its chip removed; and whether the member is choosing there now, which holds Send.
  const [composing, setComposing] = useState<
    "primary" | "chosen" | "none" | null
  >(null);
  const [choosing, setChoosing] = useState(false);
  // Opening New message or choosing a recipient focuses the editor React just mounted.
  // Do it before the member can move on to To, even when reopening the same chat.
  const [opened, setOpened] = useState(0);
  useLayoutEffect(() => {
    if (opened > 0) editor.current?.focus();
  }, [opened, editor]);

  const newMessage = useStable((nav?: Nav) => {
    const first = primaryAgent(agents, rows);
    if (first) show(first.id);
    setComposing("primary");
    setChoosing(false);
    setOpened((count) => count + 1);
    nav?.dismiss(() => editor.current?.focus());
  });

  // New message's To: line, while it is open.
  const toLine = toLineOf(composing, agent, {
    opened,
    agents: recipients,
    choosing,
    onChoosing: setChoosing,
    onChoose: (agentId) => {
      const chat = agents.find(({ id }) => id === agentId)?.chatId;
      if (composing === "none" && runnerId && chat)
        addressDraft(runnerId, chat);
      show(agentId);
      setComposing("chosen");
      setOpened((count) => count + 1);
    },
    onRemove: () => setComposing("none"),
    onClose: () => {
      setComposing(null);
      setChoosing(false);
      editor.current?.focus();
    },
  });

  // Files can finish uploading after the member has opened another message or changed To.
  const closeSent = useStable((from: typeof toLine) => {
    if (
      from &&
      toLine?.opened === from.opened &&
      toLine.selected?.id === from.selected?.id &&
      !toLine.choosing
    )
      setComposing(null);
  });
  return {
    composing,
    setComposing,
    newMessage,
    toLine,
    onSent: () => closeSent(toLine),
  };
}

/**
 * Forward message… and Share file… (chat/Forward.tsx): the dialog, opened by a message's toolbar or
 * menu (`open`) or a file's Share file… (`share`), and a forwarded card's View message. A forward
 * or a share goes to the agent's chat as any message does, through the store's journal and retries;
 * a share first reads the file and uploads it for that agent, as attaching it there would.
 * The dialog stays until the host accepts the send: a refusal says why there, and the refused send
 * goes; once accepted, or out of reach of a host that is away (the chat then shows it on its way),
 * the window shows that chat. A send for a dialog since closed changes nothing.
 */
function useForwarding(
  store: RunnerStore,
  destinations: Destination[],
  agents: Agent[],
  {
    onSent,
    onFocusSent,
    onView,
  }: {
    onSent: (agentId: string) => void;
    /** Focuses the message box of the chat a send went to. */
    onFocusSent: () => void;
    onView: (card: ForwardedMessage) => void;
  },
) {
  const [target, setTarget] = useState<Forwarding | null>(null);
  const shown = useRef<Forwarding | null>(null);
  shown.current = target;
  const member = useProfile();
  // Where focus goes as the dialog closes: back to what opened it, or once sent (`opener` null) to
  // the message box of the chat it went to, a frame later, as that chat may be mounting.
  const opener = useRef<HTMLElement | null>(null);
  const returnFocus = useStable(() => {
    const back = opener.current;
    if (back) back.focus();
    else requestAnimationFrame(onFocusSent);
  });
  const open = useStable((next: Forwarding, from?: HTMLElement | null) => {
    const focused = from ?? document.activeElement;
    opener.current = focused instanceof HTMLElement ? focused : null;
    setTarget(next);
  });
  const share = useStable((file: SentFile, from: HTMLElement | null) =>
    open({ kind: "file", file }, from),
  );
  const view = useStable(onView);
  const byId = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent])),
    [agents],
  );
  // The exact message is looked up first, so a jump never lands near a message that is gone.
  const viewOriginal = useCallback(
    async (card: ForwardedMessage): Promise<MessageKey | null> => {
      if (!byId.has(card.agent.id)) return "forward.unavailable";
      const page = await store.loadTurns({
        threadId: card.threadId,
        holding: card.itemId,
      });
      if (page === "host.notFound") return "forward.unavailable";
      if (typeof page === "string") return page;
      const item = page.turns
        .flatMap(({ items }) => items)
        .find(({ id }) => id === card.itemId);
      if (item === undefined || (item.type === "userMessage" && item.deleted))
        return "forward.unavailable";
      view(card);
      return null;
    },
    [byId, store, view],
  );

  async function sendTo(
    sentFor: Forwarding,
    to: Destination,
    params: Omit<ClientParams<"turn/start">, "submissionId" | "threadId">,
    files: SentFile[],
    card?: ForwardedMessage,
  ): Promise<MessageKey | null> {
    let id: string;
    try {
      id = store.sendMessage({ threadId: to.chatId, ...params }, files, card);
    } catch {
      return "send.noRoom";
    }
    const status = await settled(store, id);
    if (status?.state === "rejected") {
      store.removeSend(id);
      return requestErrorKey(status.error.code, params);
    }
    if (shown.current !== sentFor) return null;
    landAtEnd(to.chatId);
    opener.current = null;
    setTarget(null);
    onSent(to.id);
    return null;
  }

  async function shareFile(
    sentFor: Extract<Forwarding, { kind: "file" }>,
    to: Destination,
    note: string,
  ): Promise<MessageKey | null> {
    const read = await store.readFile(sentFor.file.id);
    if (read.outcome !== "result")
      return read.outcome === "error" &&
        read.error.code === errorCodes.not_found
        ? "file.gone"
        : "forward.readFailed";
    const { name, mediaType } = read.result.file;
    const upload = await store.uploadFile({
      agentId: to.id,
      name,
      mediaType,
      data: read.result.data,
    });
    if (upload.outcome !== "result") return "forward.uploadFailed";
    const sent = upload.result.file;
    return sendTo(sentFor, to, { text: note, attachments: [sent.id] }, [sent]);
  }

  const dialog = (
    <ForwardDialog
      target={target}
      destinations={destinations}
      onSend={async (to, note) =>
        target?.kind === "message"
          ? sendTo(
              target,
              to,
              {
                text: note,
                forward: { ...target.ref, member },
              },
              target.files,
              target.card,
            )
          : target
            ? shareFile(target, to, note)
            : null
      }
      onClose={() => setTarget(null)}
      onFocusBack={returnFocus}
      onReadFile={(fileId) => readFile(store, fileId)}
    />
  );
  return { open, share, viewOriginal, dialog };
}

/** How the send `id` stands once it is no longer on its way; gone once the window let go of it. */
function settled(
  store: RunnerStore,
  id: string,
): Promise<SubmissionStatus | undefined> {
  return new Promise((resolve) => {
    const status = () => store.getState().submissions[id]?.status;
    if (status()?.state !== "sending") {
      resolve(status());
      return;
    }
    const stop = store.subscribe(() => {
      if (status()?.state === "sending") return;
      stop();
      resolve(status());
    });
  });
}

// New agent, from the list's end, the collapsed strip's + or File › New agent, while the host is
// connected: its dialog, which gives focus back to where it was.
function useNewAgent(
  agents: Agent[],
  ready: boolean,
  onSave: (looks: AgentLooks) => Promise<MessageKey | null>,
  editor: RefObject<HTMLTextAreaElement | null>,
) {
  // The colour it starts on, worked out as it opens rather than on every render.
  const [creating, setCreating] = useState<AgentLooks["color"] | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const open = useStable(() => {
    if (!ready) return;
    const focused = document.activeElement;
    opener.current = focused instanceof HTMLElement ? focused : null;
    setCreating(nextColor(agents));
  });
  const dialog = (
    <AgentDialog
      open={creating !== null}
      onOpenChange={(open) => !open && setCreating(null)}
      color={creating ?? "amber"}
      onSave={onSave}
      returnFocus={opener}
      afterCreate={editor}
    />
  );
  return { open, dialog };
}

/** The agents not archived, in the list's order: New message's recipients and Settings' rows. */
function recipientRows(rows: ReturnType<typeof arrange>): ListedAgent[] {
  return [...rows.listed, ...rows.hidden];
}

// Settings, from the rail's picture, File › Settings… and Ctrl+,: on the section a
// caller names, else the one shown last.
function useSettings(
  props: Omit<SettingsProps, "section" | "onSection" | "returnFocus">,
) {
  const [section, setSection] = useState<SettingsSection | null>(null);
  const last = useRef<SettingsSection>("profile");
  // Focus goes back to `from` when it closes, else to where it was.
  const opener = useRef<HTMLElement | null>(null);
  const open = useStable(
    (named?: SettingsSection, from?: HTMLElement | null) => {
      const focused = document.activeElement;
      opener.current =
        from ?? (focused instanceof HTMLElement ? focused : null);
      last.current = named ?? last.current;
      setSection(last.current);
    },
  );
  // Stable, so the memoized dialog skips the window's renders for a streamed reply.
  const onSection = useStable((next: SettingsSection | null) => {
    if (next !== null) last.current = next;
    setSection(next);
  });
  const dialog = (
    <Settings
      {...props}
      returnFocus={opener}
      section={section}
      onSection={onSection}
    />
  );
  return { open, dialog };
}

/**
 * The thread pane's width beside the chat: 400 px at first, at least 320 px, and as wide as
 * the chat leaves it, so a thread can take most of the window as in Slack.
 */
const paneBounds = { initial: 400, min: 320, max: Number.POSITIVE_INFINITY };
/** The least the chat keeps beside the thread pane, as Slack's. */
const chatWidth = 300;
const paneWidthKey = "threadPaneWidth";
/** The agent open last, in `localStorage`. */
const openAgentKey = "openAgent";
/** The thread pane's column, which its handle controls. */
const threadPaneId = "thread-pane";

// The chat with the thread pane beside it, as wide as the member drags its leading border,
// up to leaving the chat its 300 px, or in a narrow window the pane in its place, with no
// handle. The pane gives way to the chat's 300 px before the agents list does (Shell's
// `conversationWidth`), its saved width kept.
function Split({
  narrow,
  pane,
  children,
}: {
  narrow: boolean;
  pane: React.ReactNode;
  children: React.ReactNode;
}) {
  const open = Boolean(pane);
  const beside = open && !narrow;
  const box = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  // Measured before the first paint, so the pane never shows at its least first.
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    setRoom(element.clientWidth);
    const observer = new ResizeObserver(([entry]) =>
      setRoom(entry?.contentRect.width ?? 0),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const [saved, setSaved] = useState(() =>
    savedWidth(localStorage, paneWidthKey, paneBounds),
  );
  const [dragged, setDragged] = useState<number | null>(null);
  const bounds = {
    ...paneBounds,
    max: clampWidth(room - chatWidth - 4, paneBounds),
  };
  const width = clampWidth(dragged ?? saved, bounds);
  return (
    <div
      ref={box}
      className="grid min-h-0 min-w-0 gap-1"
      style={{
        gridTemplateColumns: beside
          ? `minmax(0,1fr) ${width}px`
          : "minmax(0,1fr)",
      }}
    >
      <div hidden={open && narrow} className="grid min-h-0 min-w-0">
        {children}
      </div>
      {open && (
        <div id={threadPaneId} className="relative grid min-h-0 min-w-0">
          {beside && (
            <Splitter
              label={t("nav.resizeThread")}
              controls={threadPaneId}
              edge="start"
              width={width}
              bounds={bounds}
              onPreview={setDragged}
              onCommit={(next) => {
                setSaved(next);
                localStorage.setItem(paneWidthKey, String(next));
              }}
            />
          )}
          {pane}
        </div>
      )}
    </div>
  );
}

/**
 * Where focus goes back to in the chat once the thread pane closes: its message box, or the chat's
 * selected tab while another tab's page covers Messages (code review).
 */
function chatFocus(editor: HTMLTextAreaElement | null): HTMLElement | null {
  if (editor && !editor.closest("[inert]")) return editor;
  return (
    editor
      ?.closest("main")
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? null
  );
}

/**
 * The conversations that show, the chat and the thread in the pane, each with its running turn and
 * the turn whose end the window heard live.
 */
function shownOf(
  endedLive: Record<string, string>,
  ...threads: (Thread | null | undefined)[]
): Shown[] {
  return threads.flatMap((each) =>
    each
      ? [
          {
            threadId: each.id,
            turnId: each.activeTurnId,
            endedLive: endedLive[each.id] ?? null,
          },
        ]
      : [],
  );
}

/** Below this width the thread pane takes the chat's place rather than sitting beside it. */
const splitWidth = matchMedia("(max-width: 1099.98px)");
function subscribeSplit(onChange: () => void) {
  splitWidth.addEventListener("change", onChange);
  return () => splitWidth.removeEventListener("change", onChange);
}

/** `value`, worked out from the host's agents, or null while the host has not listed them. */
function whenListed<T>(agents: Agent[] | null, value: T): T | null {
  return agents === null ? null : value;
}

// The pane while there is no agent to show: the agents are loading, or the host has none, which
// New agent in the sidebar creates.
// With no model on the host no agent can be made, so it says that rather than inviting one.
function NoAgent({ loading, noModel }: { loading: boolean; noModel: boolean }) {
  return (
    <main className="flex min-h-0 min-w-0 flex-col rounded-xl bg-window ring-1 ring-fg/5">
      <p className="grid flex-1 place-items-center p-6 text-fg-2">
        {t(
          loading
            ? "agent.loading"
            : noModel
              ? "runner.modelNotReady"
              : "agent.none",
        )}
      </p>
    </main>
  );
}

// What an agent's chat adds: the agent's menu, opened from the sidebar, the header and the lines
// that say memory or a skill changed; its requests, a Connect card's answer being the server added
// for it in Add connection; its skills for the `/` picker; and its background work.
export function useAgentParts(
  store: RunnerStore,
  state: RunnerState,
  agent: Agent | null,
  /** Opens Settings › Models, as Manage models… in the agent's model picker does. */
  onManageModels: (from: HTMLElement | null) => void,
  /** Opens Forward message… (`useForwarding`), focus going back to `opener` as it closes. */
  onForward: (target: Forwarding, opener: HTMLElement | null) => void,
  /** Leave the details for an unsent message or a run's thread, returning where focus goes. */
  actions: {
    onDraft: (agent: Agent, text: string) => RefObject<HTMLElement | null>;
    onOpenRun: (agent: Agent, run: RoutineRun) => RefObject<HTMLElement | null>;
  },
) {
  const profile = useProfile();
  const menuState = useAgentMenu((s) => s);
  const [menu, setMenu] = useState<{
    agentId: string;
    tab: AgentMenuTab;
    /** The routine chosen in the dialog or opened from Activity. */
    routineId?: string;
  } | null>(null);
  const [connecting, setConnecting] = useState<{
    threadId: string;
    requestId: string;
    proposal: McpServerProposal;
  } | null>(null);
  const ready = state.connection.state === "ready";
  // The same object while the store stays, so the Threads page skips a streamed reply's render.
  const cards = useMemo(
    () => ({ load: store.listRequests, onCloseAll: store.closeAllRequests }),
    [store],
  );
  // Where focus goes back once the menu closes: the header's More, which opened it.
  const menuOpener = useRef<HTMLElement | null>(null);
  // Where the message box or a run's thread takes focus instead, read as the details close, by when the
  // thread pane they open has rendered.
  const focusAfter = useRef<RefObject<HTMLElement | null> | null>(null);
  const returnFocus = useMemo(
    () => ({
      get current() {
        return focusAfter.current?.current ?? menuOpener.current;
      },
    }),
    [],
  );
  const openMenu = useCallback(
    (
      agentId: string,
      tab: AgentMenuTab,
      from?: HTMLElement | null,
      routineId?: string,
    ) => {
      menuOpener.current = from ?? null;
      focusAfter.current = null;
      setMenu({ agentId, tab, ...(routineId !== undefined && { routineId }) });
    },
    [],
  );

  const showMessages = useRef<(() => void) | null>(null);
  // What a conversation of the agent adds: the chat's, or a thread's (null before it starts).
  const chatOf = (threadId: string | null) => ({
    onOpenMenu: (tab: AgentMenuTab, from?: HTMLElement | null) =>
      agent && openMenu(agent.id, tab, from),
    requests: {
      answers: state.answers,
      ready,
      onAnswer: (requestId: string, answer: RequestAnswer | null) =>
        threadId && store.answerRequest(threadId, requestId, answer),
      onConnect: (requestId: string, proposal: McpServerProposal) =>
        threadId && setConnecting({ threadId, requestId, proposal }),
      servers: (agent && menuState.servers[agent.id]) || undefined,
      onLoadServers: () => agent && void agentMenu.loadServers(agent.id),
    },
    cardDrafts: { drafts: state.cardDrafts, onDraft: store.setCardDraft },
    // Close all on the Threads tab's Waiting for you, in the agent's chat: it reads the open cards
    // of the threads it lists and closes those.
    ...(agent !== null &&
      threadId === agent.chatId && {
        cards,
        showMessages,
      }),
    onStopTasks: async (taskId: string | null) =>
      threadId === null ? null : store.stopTasks(threadId, taskId),
    onDeleteMessage: async (itemId: string) =>
      threadId === null ? null : store.deleteMessage(threadId, itemId),
    // The card as it will show: where the message is, from its conversation.
    onForward: ({ itemId, message, files, opener }: ForwardFrom) =>
      agent &&
      threadId &&
      onForward(
        {
          kind: "message",
          ref: { threadId, itemId },
          card: {
            ...message,
            itemId,
            author:
              message.sender === "member"
                ? { name: profile.name, color: profile.color }
                : { name: agent.name, color: agent.color },
            agent: { id: agent.id, name: agent.name, color: agent.color },
            threadId,
            inThread: threadId !== agent.chatId,
          },
          files,
        },
        opener,
      ),
    onForwardAgain: async (item: UserItem) =>
      threadId === null ? null : forwardAgain(store, threadId, item),
    onResume: async () =>
      threadId === null ? null : store.resumeTurn(threadId),
    skills: {
      page: (agent && menuState.skills[agent.id]) || null,
      load: async (after?: string) =>
        agent ? agentMenu.loadSkills(agent.id, after) : null,
      find: async (name: string) =>
        agent ? agentMenu.findSkill(agent.id, name) : undefined,
    },
    background: backgroundWork(store, threadId),
  });

  const menuAgent = state.agents?.find((a) => a.id === menu?.agentId) ?? null;
  // The earlier draft must keep its files until they have finished uploading.
  const uploading = useSyncExternalStore(store.attachments.subscribe, () =>
    Boolean(
      menuAgent &&
        state.runnerId &&
        store.attachments.sending(draftKey(state.runnerId, menuAgent.chatId)),
    ),
  );
  const dialogs = (
    <>
      <AgentMenu
        agent={menuAgent}
        tab={menu?.tab ?? "memory"}
        routineId={menu?.routineId}
        onTab={(tab, routineId) =>
          setMenu(menu && { ...menu, tab, ...(routineId && { routineId }) })
        }
        onClose={() => setMenu(null)}
        returnFocus={returnFocus}
        ready={ready}
        state={menuState}
        menu={agentMenu}
        onUpdateAgent={store.updateAgent}
        models={state.models}
        aliases={state.aliases}
        modelsVerified={state.modelsVerified}
        onManageModels={onManageModels}
        actions={{
          onDraft:
            menuAgent && !menuAgent.archived && !uploading
              ? (text) => {
                  if (menuAgent.id === agent?.id) showMessages.current?.();
                  focusAfter.current = actions.onDraft(menuAgent, text);
                  setMenu(null);
                }
              : null,
          onOpenRun: (to, run) => {
            focusAfter.current = actions.onOpenRun(to, run);
            setMenu(null);
          },
        }}
      />
      {agent && (
        <AddServerDialog
          open={connecting !== null}
          onOpenChange={(next) => !next && setConnecting(null)}
          agent={agent}
          proposal={connecting?.proposal ?? null}
          menu={agentMenu}
          onAdded={(server) =>
            connecting &&
            store.answerRequest(connecting.threadId, connecting.requestId, {
              type: "server",
              serverId: server.id,
            })
          }
        />
      )}
    </>
  );
  return { chatOf, dialogs, openMenu };
}
