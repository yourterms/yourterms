// The preview page (preview.html, served by the development server only): the agents and their
// chats on samples, with replies played out by a timer, for working on the look and for
// screenshots. The October check chat (`?thread=t-turn`) plays a scripted day as the page opens
// (`octoberDay`): a turn of work and the background review's system line, a question to answer or
// skip in the request box beside a background export, the export's wake line, and thanks the
// agent answers with a reaction; a message sent in any chat plays a turn of work. `?thread=<id>` opens a chat; `?pieces` shows the
// shared pieces instead (the avatar, a message and a chip, for a person and an agent alike), and
// `?files` the file viewer on a sample of each file type (files.tsx). Not
// part of the app or its build.
import "../theme.css";
import {
  agentColor,
  type Item,
  type RequestAnswer,
  type Thread,
  type Turn,
} from "@yourterms/protocol";
import {
  type Dispatch,
  type SetStateAction,
  StrictMode,
  useEffect,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { Avatar } from "../Avatar.tsx";
import { agentsMark, arrange } from "../agents.ts";
import { Chip } from "../Chip.tsx";
import { ChatPane } from "../chat/ChatPane.tsx";
import { Message, type Sender } from "../Message.tsx";
import { Rail } from "../Rail.tsx";
import type { CardDraft } from "../runner/sends.ts";
import { Shell } from "../Shell.tsx";
import { AgentsSidebar } from "../sidebar/AgentsSidebar.tsx";
import { FilesPreview } from "./files.tsx";
import * as fixtures from "./fixtures.ts";

// The preview runs without the preload, so its application menu does nothing, and Open with your
// default app and Show in folder do nothing.
window.files = {
  open: async () => false,
  show: async () => false,
};
window.appMenu = {
  open: async () => {},
  onCommand: () => () => {},
  setItem: () => {},
  suspend: () => {},
};

// The preview's chats are not on a host, so they have no search.
const noSearch = {
  request: null,
  onTaken: () => {},
  onLoadTurns: async () => "host.notFound" as const,
  onOpen: () => {},
  onShow: () => {},
  bar: null,
};

const noActivity = {
  rows: [],
  unread: 0,
  loaded: true,
  next: null,
  loadingMore: false,
  error: null,
};

const stoppedTurn = (turn: Turn): Turn => ({
  ...turn,
  status: "interrupted",
  reason: "user_cancelled",
  completedAt: Date.now(),
});

/**
 * Plays `steps` on the chat `threadId` until they end or Stop stops them (`streams`), changing the
 * page's sends, turns and threads; `answers` holds what waits for the member's answer to a card.
 */
function playScript(
  threadId: string,
  steps: (play: fixtures.Play) => Promise<void>,
  {
    streams,
    answers,
    pendingIn,
    updateTurn,
    updateThread,
    setTurns,
  }: {
    streams: Map<string, () => void>;
    answers: Map<string, () => void>;
    pendingIn: (
      id: string,
      send: { text: string; sentAt: number } | null,
    ) => void;
    updateTurn: (threadId: string, change: (turn: Turn) => Turn) => void;
    updateThread: (id: string, change: Partial<Thread>) => void;
    setTurns: Dispatch<SetStateAction<Record<string, Turn[]>>>;
  },
) {
  // One script owns a chat at a time: a new one stops the one before, whose send on its way is
  // withdrawn and whose running turn ends stopped.
  streams.get(threadId)?.();
  pendingIn(threadId, null);
  updateTurn(threadId, stoppedTurn);
  const signal = { stopped: false };
  streams.set(threadId, () => {
    signal.stopped = true;
  });
  const edit = (change: (turns: Turn[]) => Turn[]) =>
    setTurns((all) => ({ ...all, [threadId]: change(all[threadId] ?? []) }));
  const editLast = (change: (turn: Turn) => Turn) =>
    edit((turns) =>
      turns.map((turn, index) =>
        index === turns.length - 1 ? change(turn) : turn,
      ),
    );
  const wait = (ms: number) =>
    new Promise<void>((resolve, reject) =>
      setTimeout(
        () => (signal.stopped ? reject(new Error("stopped")) : resolve()),
        ms,
      ),
    );
  let turnId = "";
  const begin = (items: Item[], woke?: Turn["woke"]) => {
    turnId = `play-turn-${Date.now()}`;
    const turn: Turn = {
      id: turnId,
      submissionId: `s-${turnId}`,
      modelId: "m-default",
      status: "inProgress",
      startedAt: Date.now(),
      items,
      ...(woke && { woke }),
    };
    edit((turns) => [...turns, turn]);
    updateThread(threadId, {
      activeTurnId: turnId,
      lastActivityAt: Date.now(),
    });
  };
  // An item changes in its turn, whichever that is, as a task ends after its turn did.
  const update = (id: string, change: Partial<Item>) =>
    edit((turns) =>
      turns.map((turn) => ({
        ...turn,
        items: turn.items.map((item) =>
          item.id === id ? ({ ...item, ...change } as Item) : item,
        ),
      })),
    );
  const play: fixtures.Play = {
    async start(text) {
      pendingIn(threadId, { text, sentAt: Date.now() });
      await wait(400);
      pendingIn(threadId, null);
      begin([
        {
          type: "userMessage",
          id: `${Date.now()}-user`,
          text,
          at: Date.now(),
        },
      ]);
    },
    // As the runner's store, each item carries when it started.
    add: (item) =>
      editLast((turn) => ({
        ...turn,
        items: [...turn.items, { ...item, at: Date.now() }],
      })),
    update,
    async stream(id, text) {
      play.add({ type: "agentMessage", id, text: "" });
      let at = 0;
      while (at < text.length) {
        await wait(45);
        at += 2 + Math.floor(Math.random() * 6);
        update(id, { text: text.slice(0, at) } as Partial<Item>);
      }
    },
    wait,
    end(change = {}) {
      editLast(
        (turn) =>
          ({
            ...turn,
            status: "completed",
            completedAt: Date.now(),
            ...change,
          }) as Turn,
      );
      updateThread(threadId, { activeTurnId: null });
    },
    wake: (woke) => begin([], woke),
    react: (emoji) =>
      editLast((turn) => ({
        ...turn,
        reactions: [
          ...(turn.reactions ?? []),
          {
            itemId: turn.items[0]?.id ?? "",
            emoji,
            agentId: "preview",
            at: Date.now(),
          },
        ],
      })),
    answered: (requestId) =>
      new Promise((resolve) => answers.set(requestId, resolve)),
    turnId: () => turnId,
  };
  steps(play).catch(() => {});
}

const skills = {
  page: { skills: [] },
  load: async () => null,
  find: async () => undefined,
};

function Preview() {
  const [threads, setThreads] = useState(fixtures.threads);
  const [turns, setTurns] = useState(fixtures.turns);
  const [selected, setSelected] = useState<string>(
    new URLSearchParams(location.search).get("thread") ?? "t-done",
  );
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  // A new revision with each write, as the app's drafts give one.
  const revision = useRef(0);
  const nextRevision = () => {
    revision.current += 1;
    return revision.current;
  };
  // Each chat's message on its way, and whether Stop was pressed there, by chat.
  const [pending, setPending] = useState<
    Record<string, { text: string; sentAt: number }>
  >({});
  const [stopping, setStopping] = useState<Record<string, boolean>>({});
  // What the member typed into an open card, so its own answer can be sent.
  const [cardDrafts, setCardDrafts] = useState<Record<string, CardDraft>>({});
  const pendingIn = (
    id: string,
    send: { text: string; sentAt: number } | null,
  ) =>
    setPending(({ [id]: _, ...rest }) =>
      send ? { ...rest, [id]: send } : rest,
    );
  const streams = useRef(new Map<string, () => void>());
  const answers = useRef(new Map<string, () => void>());
  const heading = useRef<HTMLHeadingElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);

  const updateThread = (id: string, change: Partial<Thread>) =>
    setThreads((all) =>
      all.map((t) => (t.id === id ? { ...t, ...change } : t)),
    );
  const updateTurn = (threadId: string, change: (turn: Turn) => Turn) =>
    setTurns((all) => ({
      ...all,
      [threadId]: (all[threadId] ?? []).map((turn) =>
        turn.status === "inProgress" ? change(turn) : turn,
      ),
    }));

  function play(threadId: string, text: string) {
    const stop = fixtures.streamText(
      text,
      (delta) =>
        updateTurn(threadId, (turn) => ({
          ...turn,
          items: turn.items.map((item) =>
            item.type === "agentMessage"
              ? { ...item, text: item.text + delta }
              : item,
          ),
        })),
      () => {
        updateTurn(threadId, (turn) => ({
          ...turn,
          status: "completed",
          completedAt: Date.now(),
        }));
        updateThread(threadId, { activeTurnId: null });
      },
    );
    streams.current.set(threadId, stop);
  }

  // Plays a script on one chat until it ends or Stop stops it.
  function script(
    threadId: string,
    steps: (play: fixtures.Play) => Promise<void>,
  ) {
    playScript(threadId, steps, {
      streams: streams.current,
      answers: answers.current,
      pendingIn,
      updateTurn,
      updateThread,
      setTurns,
    });
  }

  // The member's answer or close of a card: its item changes in place, and the script goes on.
  function answer(requestId: string, given: RequestAnswer | null) {
    setTurns((all) =>
      Object.fromEntries(
        Object.entries(all).map(([id, list]) => [
          id,
          list.map((turn) => ({
            ...turn,
            items: turn.items.map((item) =>
              item.id === requestId && item.type === "request"
                ? ({
                    ...item,
                    status: given === null ? "closed" : "answered",
                    answer: given,
                  } as Item)
                : item,
            ),
          })),
        ]),
      ),
    );
    answers.current.get(requestId)?.();
    answers.current.delete(requestId);
  }

  // The sample thread that is streaming, and the scripted day, when the page opens.
  // biome-ignore lint/correctness/useExhaustiveDependencies: plays the samples once, as the page opens
  useEffect(() => {
    play("t-stream", fixtures.streamReply);
    script("t-turn", fixtures.octoberDay);
    return () => {
      streams.current.get("t-stream")?.();
      streams.current.get("t-turn")?.();
    };
  }, []);

  const agents = fixtures.agentsOf(threads);
  const thread = threads.find((t) => t.id === selected) ?? threads[0];
  const agent = agents.find((a) => a.chatId === thread?.id);
  const draftKey = thread?.id ?? "";
  // Every write to the draft, a new revision each; the preview keeps no recovery copies, so none
  // is ever refused.
  const putDraft = (text: string) => {
    nextRevision();
    setDrafts((all) => ({ ...all, [draftKey]: text }));
    return true;
  };

  function send(text: string): boolean {
    if (!thread) return false;
    setDrafts((all) => ({ ...all, [draftKey]: "" }));
    script(thread.id, (play) => fixtures.workTurn(play, text));
    return true;
  }

  // Stops the chat's script and its send: a message still on its way is withdrawn, a turn that
  // started ends stopped.
  function stop() {
    if (!thread) return;
    const id = thread.id;
    setStopping((all) => ({ ...all, [id]: true }));
    streams.current.get(id)?.();
    pendingIn(id, null);
    setTimeout(() => {
      updateTurn(id, stoppedTurn);
      updateThread(id, { activeTurnId: null });
      setStopping(({ [id]: _, ...rest }) => rest);
    }, 300);
  }

  if (!thread || !agent) return null;
  const sent = pending[thread.id];
  const groups = arrange(agents, threads);
  const mark = agentsMark([...groups.listed, ...groups.hidden]);
  return (
    <Shell
      shortcuts={{
        n: (nav) => nav.dismiss(() => editor.current?.focus()),
      }}
      address="devbox:4711"
      onSearch={() => {}}
      waiting={mark.waiting}
      rail={(nav) => (
        <Rail
          view="agents"
          onView={() => {}}
          agents={mark}
          unreadActivity={3}
          close={nav.close}
        />
      )}
      collapsible
      banner={null}
      threadBeside={false}
      list={(nav) => (
        <AgentsSidebar
          runnerId="preview"
          agents={agents}
          groups={groups}
          selectedAgentId={agent.id}
          composing={false}
          connection="ready"
          onNewMessage={() => {}}
          onSelectAgent={(id) => {
            const chosen = agents.find((a) => a.id === id);
            if (chosen) setSelected(chosen.chatId);
            nav.dismiss(() => heading.current?.focus());
          }}
          onNewAgent={() => {}}
          onUpdateAgent={async () => "host.error"}
          onDeleteAgent={async () => "host.error"}
          onResetChat={async () => "host.error"}
          onOpenAgentMenu={() => {}}
          activity={noActivity}
          onOpenActivity={() => {}}
          onActivityAction={() => Promise.resolve(null)}
          onReadAllActivity={() => {}}
          onMoreActivity={() => {}}
          view="agents"
          collapsed={nav.collapsed}
          activityScroll={{ current: 0 }}
          openedRow={null}
        />
      )}
    >
      {() => (
        <ChatPane
          headingRef={heading}
          editorRef={editor}
          thread={thread}
          agent={{
            agent,
            routines: null,
            attachments: [],
            sendingFiles: false,
            onAddFiles: () => {},
            onRemoveAttachment: () => {},
            onRestoreFiles: (_files, withText) => {
              withText();
              return null;
            },
            onOpenMenu: () => {},
            requests: {
              answers: {},
              ready: true,
              onAnswer: answer,
              onConnect: () => {},
              servers: fixtures.servers,
              onLoadServers: () => {},
            },
            cardDrafts: {
              drafts: cardDrafts,
              onDraft: (id, draft) =>
                setCardDrafts(({ [id]: _, ...rest }) =>
                  draft ? { ...rest, [id]: draft } : rest,
                ),
            },
            onStopTasks: async () => null,
            onDeleteMessage: async () => null,
            onForward: () => {},
            onForwardAgain: async () => null,
            onResume: async () => null,
            skills,
            background: {
              list: async () => ({ tasks: [], next: null }),
              output: async () => ({ text: "" }),
              stop: async () => null,
            },
            onUpdateAgent: async () => "host.error",
            onResetChat: async () => "host.error",
            onDeleteAgent: async () => "host.error",
            onRestore: async () => null,
            find: noSearch,
          }}
          newMessage={null}
          onReadFile={async () => ({ error: "host.error" })}
          turns={turns[thread.id] ?? []}
          streamed={{}}
          live={(turns[thread.id] ?? []).flatMap((turn) =>
            turn.items.flatMap((item) =>
              item.type === "request" && item.status === "open"
                ? [{ turnId: turn.id, item }]
                : [],
            ),
          )}
          pending={
            sent
              ? {
                  submissionId: `preview-${thread.id}`,
                  ...sent,
                  state: "sending",
                  turnId: null,
                  errorCode: null,
                  startsThread: false,
                  draft: sent.text,
                  files: [],
                  forwarded: null,
                  stopping: false,
                  stoppable: true,
                }
              : null
          }
          earlier={false}
          loadingEarlier={false}
          earlierError={null}
          onLoadEarlier={() => {}}
          withdrawn={null}
          syncing={false}
          stopping={stopping[thread.id] === true}
          canStop
          connection="ready"
          modelReady
          models={fixtures.models}
          draft={drafts[draftKey] ?? ""}
          draftBox={{
            revision: revision.current,
            now: () => revision.current,
          }}
          onDraftChange={putDraft}
          onReplaceDraft={putDraft}
          onUseAgainText={putDraft}
          onRecallOver={putDraft}
          onRecallBack={() => putDraft("")}
          recoveryCopy={null}
          draftNotKept={false}
          onRestoreRecoveryCopy={() => {}}
          onDismissRecoveryCopy={() => {}}
          onSend={send}
          followUps={{
            onSendNow: async () => null,
            onWithdraw: async () => null,
            onEdit: async () => null,
            onPutBack: async () => null,
            onSend: async () => null,
            onPutBackSend: async () => null,
            onRemoveSend: async () => null,
          }}
          unsent={[]}
          sendError={null}
          onStop={stop}
          onRetryDelivery={() => {}}
          unavailableReason={null}
          onReconnect={() => {}}
          onCompact={async () => null}
        />
      )}
    </Shell>
  );
}

// The shared pieces on samples: the avatar of a person and of an agent at each size, the twelve
// colours, a person's and an agent's message, and their chips.
function Pieces() {
  const person: Sender = { name: "Lena Maes", color: "stone", kind: "person" };
  const agent: Sender = { name: "Meeting notes", color: "clay", kind: "agent" };
  const now = fixtures.now;
  return (
    <main className="grid max-w-3xl gap-6 bg-window p-6 text-fg">
      <section className="flex items-end gap-4">
        {(["xs", "sm", "md", "lg"] as const).map((size) => (
          <span key={size} className="flex items-end gap-2">
            <Avatar {...person} size={size} />
            <Avatar {...agent} size={size} />
          </span>
        ))}
        <Avatar name="" color="amber" kind="person" />
      </section>
      <section className="grid w-fit grid-cols-6 gap-3">
        {agentColor.options.map((color) => (
          <Avatar
            key={color}
            name={color === "iris" ? "Notes for the board" : color}
            color={color}
            kind="agent"
          />
        ))}
      </section>
      <section>
        <Message sender={person} at={now - 6 * 60_000}>
          <p className="text-body">Plan the office move for us</p>
        </Message>
        <Message sender={agent} at={now - 5 * 60_000}>
          <p className="text-body">Here is a plan for the move.</p>
        </Message>
        <Message sender={agent} at={now - 4 * 60_000} grouped>
          <p className="text-body">The landlord confirmed Friday.</p>
        </Message>
      </section>
      <section className="flex gap-2">
        <Chip who={person} onRemove={() => {}} />
        <Chip who={agent} selected onRemove={() => {}} />
      </section>
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("preview.html has no #root element");
createRoot(root).render(
  <StrictMode>
    {new URLSearchParams(location.search).has("pieces") ? (
      <Pieces />
    ) : new URLSearchParams(location.search).has("files") ? (
      <FilesPreview />
    ) : (
      <Preview />
    )}
  </StrictMode>,
);
