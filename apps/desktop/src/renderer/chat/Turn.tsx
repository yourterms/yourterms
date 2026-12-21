import * as Menu from "@radix-ui/react-dropdown-menu";
import {
  type AgentFile,
  type ForwardedMessage,
  type Item,
  isThreadParent,
  type Reaction,
  type Thread,
  type ThreadParentItem,
  type Turn,
} from "@yourterms/protocol";
import { lexer, type Token } from "marked";
import {
  createContext,
  Fragment,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { LearningActions } from "../agent/LearningHistory.tsx";
import { IconButton } from "../IconButton.tsx";
import {
  AgainIcon,
  BackgroundIcon,
  CheckIcon,
  ErrorIcon,
  ForwardIcon,
  MemoryIcon,
  MoreIcon,
  RoutineIcon,
  SearchIcon,
  SkillIcon,
  Spinner,
  ThreadIcon,
  TrashIcon,
} from "../icons.tsx";
import { errorBox, quietLine } from "../look.ts";
import { DropdownOn, MenuItem } from "../MenuParts.tsx";
import {
  actionKeys,
  Message,
  type Sender,
  useMemberSender,
} from "../Message.tsx";
import { menuContent, menuItem, menuPadding } from "../menu.ts";
import {
  compactErrorKey,
  type MessageKey,
  t,
  turnErrorKey,
} from "../messages.ts";
import { ConfirmDialog } from "../sidebar/ConfirmDialog.tsx";
import type { SentFile } from "../viewer/store.ts";
import { CopyButton } from "./CopyButton.tsx";
import { type FileRead, SentFiles } from "./Files.tsx";
import { ForwardedCard, type ForwardFrom } from "./Forward.tsx";
import {
  byReview,
  compactLook,
  fromElsewhere,
  isCompact,
  isPrompt,
  isReaction,
  isRunPost,
  isSilent,
} from "./grouping.ts";
import { MarkdownTokens } from "./Markdown.tsx";
import { Reactions } from "./Reactions.tsx";
import { type RequestHandlers, RequestLine } from "./RequestCard.tsx";
import { hasText } from "./recall.ts";
import { SystemLine } from "./SystemLine.tsx";
import {
  blockTokens,
  settledBreaks,
  settleStreamingMarkdown,
} from "./streamingMarkdown.ts";
import { usePacedText, useRevealFade } from "./streamReveal.ts";
import { TaskLine, type TaskWork } from "./Tasks.tsx";
import {
  PostedNotice,
  RepliedToThread,
  ThreadLine,
  type TurnThreads,
} from "./Threads.tsx";
import {
  ChangeLine,
  changeWords,
  OpenLines,
  StatusMark,
  useWholeText,
  WorkRun,
} from "./ToolCall.tsx";
import {
  type Change,
  isChange,
  learningSaves,
  placeChanges,
  type RunItem,
  runTime,
  startsRun,
  toolRow,
} from "./toolRows.ts";
import type { JumpTarget } from "./useJump.ts";
import { useRowState } from "./virtualRows.tsx";
import { wakeMarks, wakeWords } from "./wakes.ts";

/** The look of an action under a turn, such as Edit and send again: quiet until pointed at. */
export const turnAction =
  "control inline-flex h-8 items-center gap-2 rounded-lg px-3 font-semibold text-fg-2 text-ui hover:bg-hover hover:text-fg aria-disabled:text-fg-3 aria-disabled:hover:bg-transparent";

/**
 * What an agent's chat adds to its turns: request cards, background tasks' rows, and the lines
 * that open its menu.
 */
export type AgentTurns = RequestHandlers & {
  /** The agent as its messages' sender. */
  sender: Sender;
  /** A routine's line in words, from the routine as it is now. */
  routineWords: (routineId: string) => string;
  /** Shows a message in the conversation that holds it, as a search match is shown. */
  onShowAt: (target: JumpTarget) => void;
  /** The branches on this conversation’s messages, including Continue in thread. */
  threads?: TurnThreads;
  /**
   * Opens the agent's menu on a tab: Memory or Skills from the line that says it changed,
   * Connections from a Connect card.
   */
  onOpenMenu: (tab: "memory" | "skills" | "connections") => void;
  /** What a background task's row reads, and on the Background work tab stops. */
  tasks: TaskWork;
  /** Deletes one of the member's messages; resolves with why it did not, or null. */
  onDeleteMessage: (itemId: string) => Promise<MessageKey | null>;
  /** Forward message… on a message: opens the dialog for it. */
  onForward: (from: ForwardFrom) => void;
  /** A host that kept model calls can show them for this turn. */
  onInspect?: (opener: HTMLElement | null, turnId?: string) => void;
  /**
   * Sends one of the member's forwards again, from itself, after its turn failed or stopped;
   * resolves why it did not go, or null.
   */
  onForwardAgain: (item: UserItem) => Promise<MessageKey | null>;
  /** Shows an open card in the request box above the message box; null where there is none. */
  onShowRequest: ((requestId: string) => void) | null;
};

/** Why a completed turn ended before the model had finished. */
const incompleteLabel = {
  output_limit: "turn.cutOff",
  step_limit: "turn.stepLimit",
} satisfies Record<string, MessageKey>;

/** The label of a turn that has ended. */
export function outcomeLabel(turn: Turn): MessageKey | null {
  switch (turn.status) {
    case "inProgress":
      return null;
    case "completed":
      return turn.incomplete
        ? incompleteLabel[turn.incomplete.reason]
        : "turn.completed";
    case "failed":
      return "turn.failed";
    case "interrupted":
      return turn.reason === "user_cancelled"
        ? "turn.stopped"
        : "turn.interrupted";
  }
}

export type UserItem = Extract<Item, { type: "userMessage" }>;

// One turn as Slack lays out messages: the member's message, then the agent's, which holds its
// reply's items in the order they started (text, runs of work and shared files) and how the turn
// ended with its actions; a message the member sent during the reply splits the agent's message
// there. A stopped, interrupted or failed turn keeps its partial reply. As Slack, Teams, Claude and
// Codex render an agent's turn: the agent's message appears with its first content or with its
// placeholder, the agent's status where its words will appear, and grows downwards; each run of
// reasoning, tool calls, cards and background tasks between the reply's texts is one line whose
// words change in place (ToolCall.tsx), saying once it is done only how long it worked, the turn's
// first run the whole turn's time once the turn has ended; the agent's own words are never folded,
// and nothing moves or collapses as the turn ends. What a background review changed after the turn
// follows it as a system line, and a Compact turn is one. Every message has the floating toolbar:
// Continue in thread, Copy text and More actions. A reply the member stopped says no outcome; an empty
// Send goes on with it, as Codex's (`Composer`).
/**
 * The running turn's (`turnId`'s) placeholder, its agent's status where its reply's words will
 * appear, made for what the agent is doing (`activity`, or null for working in general).
 */
export const LiveStatus = createContext<{
  turnId: string;
  placeholder: (activity: string | null) => ReactNode;
} | null>(null);

export const TurnGroup = memo(function TurnGroup({
  turn,
  grouped,
  unreadFrom = false,
  onRetryPrompt,
  onUseAgain,
  hasDraft,
  onReadFile,
  agent,
  reveal,
}: {
  turn: Turn;
  /** Its first message goes on from the message before, from the same sender (`layoutOf`). */
  grouped: boolean;
  /** In a thread pane: its reply starts the replies the member had not read, under a New line. */
  unreadFrom?: boolean;
  onRetryPrompt: (text: string, replace: boolean) => void;
  /** Use again on the member's message: its text into the message box; none without one. */
  onUseAgain?: UseAgain;
  /** The message box holds a draft, which Edit and send again must not overwrite unasked. */
  hasDraft: boolean;
  /** Reads a sent or shared file, to preview or download it. */
  onReadFile: (fileId: string) => Promise<FileRead>;
  /** The agent's requests, lines and name. */
  agent: AgentTurns;
  /**
   * What the chat's search, an Activity row or Show original message shows in this turn: its item, one
   * object per request, so a request to show it again opens its run again.
   */
  reveal?: { itemId: string };
}) {
  const live = turn.status === "inProgress";
  // A turn that ends while shown fades its end line in; one loaded already ended does not move.
  const [startedLive] = useState(live);
  const liveStatus = useContext(LiveStatus);
  const { prompt, said } = ownMessage(turn, agent.threads);
  // A follow-up shows above the input field while it waits, and as its message once it joined. A
  // text still streaming shows once it has something to show, such as past a list item held back
  // until its line ends, so the agent's message never starts empty.
  const reviewed = turn.items.filter(byReview);
  const shown = placeChanges(turn.items).filter(
    (item) =>
      item !== prompt &&
      item.type !== "followUp" &&
      item.type !== "wake" &&
      !isReaction(item) &&
      // Only the turn's last item is still being written; a run's summary shows before its
      // result.
      !(
        item.type === "agentMessage" &&
        !item.routine &&
        !showsText(item.text, live && item === turn.items.at(-1))
      ) &&
      !byReview(item),
  );
  const timeOf = (run: RunItem[]) => runTime(run, shown, turn);
  // Kept by the conversation, so a run opened stays open when its row scrolls away and back.
  const [opened, setOpened] = useRowState<ReadonlySet<string>>(
    `opened:${turn.id}`,
    new Set(),
  );
  const lines = useMemo(
    () => ({
      opened,
      toggle: (id: string) =>
        setOpened((was) => {
          const next = new Set(was);
          if (!next.delete(id)) next.add(id);
          return next;
        }),
    }),
    [opened, setOpened],
  );
  if (isCompact(turn))
    return (
      <div data-turn={turn.id}>
        <CompactLine turn={turn} fadeIn={startedLive} agent={agent} />
      </div>
    );
  const [routine] = turn.items;
  if (routine?.type === "routine")
    return (
      <div data-turn={turn.id}>
        <RoutineLine item={routine} at={turn.startedAt} agent={agent} />
      </div>
    );
  if (
    shown.length === 0 &&
    reviewed.length === 0 &&
    leaves(turn, said !== undefined)
  )
    return null;

  // The agent's message, split where the member sent a message during the reply.
  const parts: (Item[] | UserItem)[] = [[]];
  for (const item of shown) {
    if (item.type === "userMessage") parts.push(item, []);
    else (parts.at(-1) as Item[]).push(item);
  }
  const replyText = textOf(shown);
  const footShows = !live && endShows(turn, replyText);
  // While the turn runs and its reply is not writing words, its status stands where they will
  // appear, which the first words then take.
  const placeholder =
    live &&
    liveStatus?.turnId === turn.id &&
    shown.at(-1)?.type !== "agentMessage"
      ? liveStatus.placeholder(activityOf(turn))
      : null;
  return (
    <OpenLines.Provider value={lines}>
      <div data-turn={turn.id}>
        {said && (
          <MemberMessage
            item={said}
            turnId={turn.id}
            at={turn.startedAt}
            grouped={grouped}
            reveal={reveal?.itemId === said.id}
            onReadFile={onReadFile}
            onUseAgain={onUseAgain}
            agent={agent}
            reactions={turn.reactions}
          />
        )}
        {parts.map((part, index) => {
          if (!Array.isArray(part))
            return (
              <MemberMessage
                key={part.id}
                item={part}
                turnId={turn.id}
                reveal={reveal?.itemId === part.id}
                onReadFile={onReadFile}
                onUseAgain={onUseAgain}
                agent={agent}
                note={t("chat.sentDuringReply")}
                reactions={turn.reactions}
              />
            );
          const first = index === 0;
          const last = index === parts.length - 1;
          if (part.length === 0 && !(last && (footShows || placeholder)))
            return null;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: a run's place among the turn's parts is its identity, as parts only join at the end
            <Fragment key={index}>
              {first && unreadFrom && (
                <Divider label={t("thread.new")} strong />
              )}
              <AgentMessage
                items={part}
                turnId={turn.id}
                at={turn.startedAt}
                grouped={first && said === undefined && grouped}
                live={live}
                agent={agent}
              >
                <Reply
                  items={part}
                  // Only the turn's last part is still being written.
                  live={live && last}
                  timeOf={timeOf}
                  onReadFile={onReadFile}
                  agent={agent}
                  reveal={reveal}
                />
                {last && placeholder}
                {last && footShows && (
                  <TurnEnd
                    turn={turn}
                    fadeIn={startedLive}
                    onNew={agent.threads?.onNew}
                    replyText={replyText}
                    prompt={prompt && !prompt.deleted ? prompt.text : null}
                    onForwardAgain={forwardAgainOf(prompt, agent)}
                    hasDraft={hasDraft}
                    onRetryPrompt={onRetryPrompt}
                  />
                )}
              </AgentMessage>
            </Fragment>
          );
        })}
        {reviewed.length > 0 && (
          <ReviewLine
            changes={reviewed}
            at={
              reviewed.at(-1)?.at ||
              (turn.status === "inProgress" ? turn.startedAt : turn.completedAt)
            }
            agent={agent}
            turn={turn}
          />
        )}
      </div>
    </OpenLines.Provider>
  );
});

// What a background review changed after the turn (apps/runner/README.md "Memory, skills and
// the background review"), as one system line after it, Hermes's line of its own:
// "Assistant updated its memory and created the skill ‘Weekly report’", opening the agent's
// Memory, or Skills when only skills changed; a skill that may still hold what the member asked
// to forget is said after it in the line's grey, as any failed step: no red, no
// button. A thread on it hangs on its first change.
function ReviewLine({
  changes,
  at,
  agent,
  turn,
}: {
  changes: Change[];
  /** When the review saved: its last line's time, else its turn's end. */
  at: number;
  agent: AgentTurns;
  turn: Turn;
}) {
  const { icon, words, did, warning, memory } = reviewLine(
    changes,
    agent.sender.name,
  );
  const [first] = changes;
  const [save] = learningSaves(changes).keys();
  const text = "min-w-0 py-0.5 [overflow-wrap:anywhere]";
  // Only what was saved opens Memory or Skills; the warning is words alone.
  return (
    <SystemLine
      icon={icon}
      at={at}
      onOpen={
        did === ""
          ? undefined
          : () => agent.onOpenMenu(memory ? "memory" : "skills")
      }
      after={
        <>
          {save !== undefined && <LearningActions key={save} id={save} />}
          {did !== "" && warning !== "" && (
            <span className={text}>{warning}</span>
          )}
        </>
      }
      {...systemTools(
        agent,
        first && isThreadParent(first, turn) ? first : undefined,
        words,
      )}
    >
      <span className={text}>{did === "" ? warning : did}</span>
    </SystemLine>
  );
}

/** A review's line: its icon, its words, and whether it changed the memory, which it opens. */
function reviewLine(
  changes: Change[],
  name: string,
): {
  icon: ReactNode;
  words: string;
  /** What it saved, which opens Memory or Skills; "" for warnings alone. */
  did: string;
  /** The skills that may still hold what the member asked to forget; "" for none. */
  warning: string;
  memory: boolean;
} {
  const memory = changes.some(({ type }) => type === "memoryChanged");
  const did = reviewWords(changes, name);
  const warning = changes
    .filter(({ type }) => type === "skillNotCleared")
    .map((each) => `${changeWords(each)}.`)
    .join(" ");
  const words = [did, warning].filter((part) => part !== "").join(" ");
  return {
    icon: memory ? <MemoryIcon /> : <SkillIcon />,
    words,
    did,
    warning,
    memory,
  };
}

/** "Assistant updated its memory and created the skill ‘…’", or nothing for warnings alone. */
function reviewWords(changes: Change[], name: string): string {
  const did = [
    ...(changes.some(({ type }) => type === "memoryChanged")
      ? [t("system.reviewMemory")]
      : []),
    ...changes.flatMap((change) =>
      change.type === "skillChanged"
        ? [
            t(
              change.change === "created"
                ? "system.reviewSkillCreated"
                : "system.reviewSkillUpdated",
              { name: change.name },
            ),
          ]
        : [],
    ),
  ];
  return did.length === 0
    ? ""
    : t("system.reviewed", {
        name,
        did: new Intl.ListFormat(undefined, { type: "conjunction" }).format(
          did,
        ),
      });
}

/**
 * A system line's toolbar and the line of its thread under it, as a message's (Slack lets a
 * system message take a thread): Copy text with its words, and Continue in thread on `target`, the
 * line's item when the protocol's `isThreadParent` allows one (every system line: a
 * Compact's, a wake's, a background review's). More actions would hold nothing for a line.
 */
export function systemTools(
  agent: AgentTurns,
  target: ThreadParentItem | undefined,
  copy: string,
): { toolbar: ReactNode; thread: ReactNode } {
  const { threads } = agent;
  const thread = target && threads?.on(target.id);
  return {
    toolbar: <MessageTools thread={threadAction(agent, target)} copy={copy} />,
    thread:
      threads &&
      thread?.map((branch) => (
        <ThreadLine
          key={branch.id}
          thread={branch}
          agent={agent.sender}
          onOpen={() => threads.onOpen(branch.id)}
        />
      )),
  };
}

/** The item of a system line a thread can hang on. */
type SystemParent = Exclude<
  ThreadParentItem,
  { type: "userMessage" | "agentMessage" }
>;

/**
 * The icon and words of the system line a thread hangs on, as the chat draws it, where the pane
 * shows the thread's parent and where the chat names it: a Compact's from its item alone; a wake's
 * and a review's from the chat's loaded turns, which hold what the line names, else in general
 * words.
 */
export function systemLineOf(
  item: SystemParent,
  chat: {
    turns: Turn[] | undefined;
    /** A thread hangs on the item, or the pane is open on it (`TurnThreads.taken`). */
    isTaken: (itemId: string) => boolean;
    agentName: string;
  },
): { icon: ReactNode; words: string } {
  switch (item.type) {
    case "routine":
      return { icon: <RoutineIcon />, words: t("routines.line") };
    case "compaction":
      return {
        icon: <StatusMark status="completed" />,
        words: t(
          item.nothingToSummarise
            ? "line.nothingToSummarise"
            : "line.compacted",
        ),
      };
    case "wake": {
      const turns = chat.turns ?? [];
      const mark = wakeMarks(turns, chat.isTaken).find(
        (each) => each?.anchor?.id === item.id,
      );
      const { lead, rest } = wakeWords(
        mark ?? { events: [], missing: 1, at: 0 },
      );
      return { icon: <BackgroundIcon />, words: `${lead} ${rest}` };
    }
    default: {
      const turn = chat.turns?.find((each) =>
        each.items.some(({ id }) => id === item.id),
      );
      const changes = turn?.items.filter(byReview) ?? [item];
      const { icon, words } = reviewLine(changes, chat.agentName);
      return { icon, words };
    }
  }
}

/** Opens the routine's thread at the run a quote copies: at its reply, else at its turn. */
function openRun(
  agent: AgentTurns,
  threadId: string,
  run: NonNullable<Extract<Item, { type: "agentMessage" }>["routine"]>,
): void {
  agent.threads?.onOpen(threadId);
  if (run.turnId !== undefined)
    agent.onShowAt({
      threadId,
      turnId: run.turnId,
      itemId: run.itemId ?? run.turnId,
      words: [],
      wash: true,
    });
}

// A routine's own line, the system line its thread hangs on: its mark and its words, from the
// routine as it is now, drawn as any system line.
function RoutineLine({
  item,
  at,
  agent,
}: {
  item: Extract<Item, { type: "routine" }>;
  at: number;
  agent: AgentTurns;
}) {
  const words = agent.routineWords(item.routineId);
  return (
    <SystemLine
      icon={<RoutineIcon />}
      at={at}
      {...systemTools(agent, item, words)}
    >
      <span className="min-w-0 truncate">{words}</span>
    </SystemLine>
  );
}

// A Compact turn (`thread/compact`) as a system line: its mark in the gutter and one line,
// Compacting context… while the summary is written, then its outcome (`compactLook`); a real
// failure's reason under it, as a turn's end says it. A thread hangs on its compaction once it has
// summarised or found nothing to summarise (`isThreadParent`).
function CompactLine({
  turn,
  fadeIn,
  agent,
}: {
  turn: Turn;
  fadeIn: boolean;
  agent: AgentTurns;
}) {
  const { mark, words, reason } = compactLook(turn);
  const line = turn.items.find(
    (item): item is Extract<Item, { type: "compaction" }> =>
      item.type === "compaction",
  );
  return (
    <SystemLine
      icon={<StatusMark status={mark} />}
      at={turn.startedAt}
      details={
        reason && (
          <TurnEnd
            turn={turn}
            fadeIn={fadeIn}
            replyText=""
            prompt={null}
            hasDraft={false}
            onRetryPrompt={() => {}}
          />
        )
      }
      {...(mark !== "running" &&
        systemTools(
          agent,
          line && isThreadParent(line, turn) ? line : undefined,
          t(words),
        ))}
    >
      <span className="min-w-0 truncate">{t(words)}</span>
    </SystemLine>
  );
}

/**
 * Whether a reply's text shows anything: while it streams, past what is held back (a list item or
 * table still being written). A text with a finished block before a blank line shows, so only its
 * first block is ever settled here, as `ReplyMarkdown` settles its last block.
 */
function showsText(text: string, live: boolean): boolean {
  if (!live) return text.trim() !== "";
  const blank = text.indexOf("\n\n");
  if (blank !== -1 && text.slice(0, blank).trim() !== "") return true;
  return settleStreamingMarkdown(text).trim() !== "";
}

/** The texts of a reply's items, as Copy text copies them. */
function textOf(items: Item[]): string {
  return items
    .flatMap((item) =>
      item.type === "agentMessage" && item.text !== "" ? [item.text] : [],
    )
    .join("\n\n");
}

/**
 * Whether a turn with nothing else to show shows nothing: one that held only a deleted message, as
 * a thread's message sent to the chat or one that started a thread, leaves with it, and a silent
 * turn without the member's message shows only its work, if any, which shows the silence was on
 * purpose.
 */
function leaves(turn: Turn, said: boolean): boolean {
  if (said) return false;
  return isSilent(turn) || turn.items.some(answeredElsewhere);
}

/**
 * The turn's own message, and that message when it shows: a deleted one leaves the chat unless a
 * thread hangs on it. A steer shows in the reply, where it joined.
 */
function ownMessage(turn: Turn, threads: TurnThreads | undefined) {
  const prompt = turn.items.find(isPrompt);
  const said =
    prompt && (!prompt.deleted || threads?.on(prompt.id)) ? prompt : undefined;
  return { prompt, said };
}

// The toolbar and both menus offer the same action. A routine owns its line and its
// quotes, so when its thread is gone neither can start another one.
function threadAction(agent: AgentTurns, target?: ThreadParentItem) {
  const { threads } = agent;
  if (!threads || !target) return;
  if (target.type === "routine") {
    const thread = threads
      .on(target.id)
      ?.find((item) => item.routineId === target.routineId);
    return (
      thread && {
        label: t("thread.view"),
        onSelect: () => threads.onOpen(thread.id),
      }
    );
  }
  const run = target.type === "agentMessage" ? target.routine : undefined;
  if (run?.threadId) {
    const thread = threads.get(run.threadId);
    return (
      thread && {
        label: t("thread.view"),
        onSelect: () => openRun(agent, thread.id, run),
      }
    );
  }
  return { label: t("thread.reply"), onSelect: () => threads.onReply(target) };
}

// The agent's message: its items in the text column, with the toolbar's Continue in thread on its
// last text, Forward message… and Copy text, which copies
// its texts as Markdown, and More actions with Forward message…, also on right-click. A reply still
// being written takes no thread and goes nowhere yet.
function AgentMessage({
  items,
  turnId,
  at,
  grouped,
  live,
  agent,
  children,
}: {
  items: Item[];
  /** Its turn; unknown for a send on its way, whose reply is not written yet. */
  turnId?: string;
  /** When it started; left out where that is not known yet. */
  at?: number;
  grouped: boolean;
  live: boolean;
  agent: AgentTurns;
  children: ReactNode;
}) {
  const text = textOf(items);
  const target = live
    ? undefined
    : items.findLast(
        (item): item is ThreadParentItem =>
          item.type === "agentMessage" && (item.text !== "" || isRunPost(item)),
      );
  const run = items.find(isRunPost)?.routine;
  const thread = threadAction(agent, target);
  const moreTrigger = useRef<HTMLButtonElement>(null);
  const forward =
    target && turnId !== undefined
      ? () =>
          agent.onForward({
            itemId: target.id,
            message: {
              sender: "agent",
              turnId,
              text,
              // When its text began, not its turn.
              at:
                items.find(
                  (item) => item.type === "agentMessage" && item.text !== "",
                )?.at ??
                at ??
                0,
            },
            files: items.flatMap((item) =>
              item.type === "sharedFile" ? [item.file] : [],
            ),
            opener: openerOf(moreTrigger.current),
          })
      : undefined;
  // A failure can have a call to inspect even when it left no text to forward. A result posted
  // from another conversation belongs to that conversation, not this turn.
  const inspect =
    agent.onInspect && turnId && !live && !items.some(answeredElsewhere)
      ? () => agent.onInspect?.(openerOf(moreTrigger.current), turnId)
      : undefined;
  // Keep the menu from the reply's start so its row is never replaced as it ends.
  const menu = (
    <>
      {thread && <ThreadItem {...thread} />}
      {(forward || !inspect) && <ForwardItem onForward={forward} />}
      {inspect && (
        <MenuItem onSelect={inspect}>
          <SearchIcon />
          {t("inspect.reply")}
        </MenuItem>
      )}
    </>
  );
  // Busy while it is written, so a screen reader's browse mode does not read it half made.
  return (
    <div aria-busy={live || undefined}>
      <Message
        sender={agent.sender}
        at={at}
        grouped={grouped}
        menu={menu}
        mark={run && <RoutineMark name={run.name} manual={run.manual} />}
        toolbar={
          (text !== "" || target || inspect) && (
            <MessageTools
              thread={thread}
              copy={text}
              onForward={forward}
              more={
                (forward || inspect) && (
                  <MoreActions items={menu} trigger={moreTrigger} />
                )
              }
            />
          )
        }
      >
        <div className="grid gap-1">{children}</div>
      </Message>
    </div>
  );
}

/**
 * The agent's message for a send on its way: its header and the reply's placeholder, laid out as
 * the turn's message it becomes.
 */
export function PendingReply({
  at,
  agent,
  placeholder,
}: {
  at?: number;
  agent: AgentTurns;
  placeholder: ReactNode;
}) {
  return (
    <AgentMessage items={[]} at={at} grouped={false} live agent={agent}>
      {placeholder}
    </AgentMessage>
  );
}

/** What a running turn is doing, as its running tool's line names it; null for working in general. */
function activityOf(turn: Turn): string | null {
  const call = turn.items.findLast(
    (item): item is Extract<Item, { type: "toolCall" }> =>
      item.type === "toolCall" && item.status === "running",
  );
  return call ? toolRow(call).label : null;
}

/**
 * Whether an ended turn says how it ended: stopped, interrupted, failed or cut off, or that its
 * reply came back empty; a turn that simply completed with its answer says nothing, and neither
 * does a message a thread sent to the chat, a silent wake, a card standing for its answer or a
 * Compact turn, whose line says its outcome.
 */
function endShows(turn: Turn, replyText: string): boolean {
  if (turn.items.some(answeredElsewhere)) return false;
  if (turn.status !== "completed" || turn.incomplete) return true;
  return (
    replyText === "" &&
    !turn.silent &&
    !turn.items.some((item) => item.type === "request") &&
    !isCompact(turn)
  );
}

/**
 * A message's floating toolbar, in Slack's order: Continue in thread while the chat shows
 * threads, then Forward message…, then Copy text where Slack has
 * Save for later, then More actions. Labels and keys show as tooltips above.
 */
function MessageTools({
  thread,
  copy,
  onForward,
  more,
}: {
  thread: ReturnType<typeof threadAction>;
  copy: string;
  /** Forward message…, on a message that can go. */
  onForward?: () => void;
  /** More actions, with its menu's items. */
  more?: ReactNode;
}) {
  return (
    <>
      {thread && (
        <IconButton
          toolbar
          shortcut={actionKeys.reply}
          label={thread.label}
          onClick={thread.onSelect}
        >
          <ThreadIcon />
        </IconButton>
      )}
      {onForward && (
        <IconButton
          toolbar
          shortcut={actionKeys.forward}
          label={t("forward.message")}
          onClick={onForward}
        >
          <ForwardIcon />
        </IconButton>
      )}
      {copy !== "" && (
        <CopyButton
          label={t("message.copy")}
          text={copy}
          toolbar
          shortcut={actionKeys.copy}
        />
      )}
      {more}
    </>
  );
}

/**
 * A message no turn of the chat answers: one a thread sent to the chat (the member's reply sent
 * there too, or a posted result), or one that started a thread.
 */
function answeredElsewhere(item: Item): boolean {
  if (item.type === "userMessage") return fromElsewhere(item);
  return (
    item.type === "agentMessage" &&
    (item.fromThread !== undefined || item.routine !== undefined)
  );
}

// The member's message, the turn's or one sent during it, with its toolbar (Continue in thread, Copy
// text, More actions with Use again and Delete message…) and, in a chat, the line of its thread under it and, for
// a reply sent here from a thread, the line naming that thread above it. Deleted, it leaves the
// chat, unless a thread hangs on it.
function MemberMessage({
  item,
  turnId,
  at,
  grouped = false,
  reveal,
  onReadFile,
  onUseAgain,
  agent,
  note,
  reactions,
}: {
  item: UserItem;
  turnId: string;
  /** When it was sent; unknown for one sent during the reply. */
  at?: number;
  grouped?: boolean;
  /** A search shows it. */
  reveal: boolean;
  onReadFile: (fileId: string) => Promise<FileRead>;
  onUseAgain?: UseAgain;
  agent: AgentTurns;
  note?: string;
  /** The reactions to the turn's messages, of which those to this one show under it. */
  reactions?: Reaction[];
}) {
  const { threads } = agent;
  const thread = threads?.on(item.id);
  const from = threads && item.fromThread;
  const action = threadAction(agent, item);
  const member = useMemberSender();
  const menu = useMessageMenu(
    item.id,
    () => agent.onDeleteMessage(item.id),
    (opener) => agent.onForward(forwardOf(item, turnId, at, opener)),
    againOf(item, onUseAgain),
    action?.onSelect,
  );
  if (item.deleted && !thread) return null;
  // Removing the menu remounts the message when its thread stays. Keep the dialog beside
  // it so the deletion event cannot reopen the dialog while the host's answer is pending.
  return (
    <>
      <Message
        sender={member}
        at={at}
        grouped={grouped}
        menu={item.deleted ? undefined : menu.items}
        toolbar={
          item.deleted ? null : (
            <MessageTools
              thread={action && { ...action, label: t("thread.replyToYours") }}
              copy={item.text}
              onForward={menu.forward}
              more={menu.button}
            />
          )
        }
      >
        <div data-message={item.id} className="grid gap-1">
          {threads && from && (
            <RepliedToThread
              line={
                threads.gone(from.threadId)
                  ? null
                  : threads.parentLine(from.threadId)
              }
              onOpen={() => threads.onOpen(from.threadId)}
            />
          )}
          {item.deleted ? (
            <DeletedMessage />
          ) : (
            <UserMessage
              id={item.id}
              reveal={reveal}
              text={item.text}
              file={item.file}
              attachments={item.attachments}
              forwarded={item.forwarded}
              at={item.at ?? at}
              onReadFile={onReadFile}
              note={
                note ?? (item.alsoInChat ? t("thread.alsoInChat") : undefined)
              }
            />
          )}
          {!item.deleted && (
            <Reactions
              reactions={reactions?.filter(({ itemId }) => itemId === item.id)}
              nameOf={() => agent.sender.name}
            />
          )}
          {threads &&
            thread?.map((branch) => (
              <ThreadLine
                key={branch.id}
                thread={branch}
                agent={agent.sender}
                onOpen={() => threads.onOpen(branch.id)}
              />
            ))}
        </div>
      </Message>
      {menu.dialog}
    </>
  );
}

/**
 * Use again on the member's message `item`, given where it can go (`onUseAgain`): only one whose
 * whole text the window holds (`hasText`), so not a message of files alone, a long one kept as a
 * file, or anything not the member's.
 */
export function againOf(
  item: Item | null | undefined,
  onUseAgain: UseAgain | undefined,
): (() => void) | undefined {
  if (!hasText(item) || !onUseAgain) return;
  return () => onUseAgain(item);
}

/** Use again on the member's message `item`. */
export type UseAgain = (item: UserItem) => void;

/**
 * The member's message as Forward message… takes it: its note, and for a forward the message it
 * quoted, nested one level deep (the runner's `forwardOf`).
 */
function forwardOf(
  item: UserItem,
  turnId: string,
  at: number | undefined,
  opener: HTMLElement | null,
): ForwardFrom {
  const quoted = item.forwarded && { ...item.forwarded, forwarded: undefined };
  return {
    itemId: item.id,
    message: {
      sender: "member",
      turnId,
      text: item.text,
      at: item.at ?? at ?? 0,
      ...(quoted && { forwarded: quoted }),
    },
    files: item.attachments ?? [],
    opener,
  };
}

/** Forward again on the turn's own message, when it is a forward. */
function forwardAgainOf(prompt: UserItem | undefined, agent: AgentTurns) {
  if (!prompt?.forwarded || prompt.deleted) return undefined;
  return () => agent.onForwardAgain(prompt);
}

/**
 * Forward again under a forward's turn that failed or stopped: waiting while the send is made, and
 * once it is, Forwarded again in its place, so a second press sends nothing more; saying why when
 * it could not go, such as a long note's file that could not be read.
 */
// The turns whose forward was sent again, kept while the window lives, so a row the view let go of
// and drew again, as the send moved it to the chat's end, still says so.
const forwardedAgain = new Set<string>();

function ForwardAgain({
  turnId,
  onForwardAgain,
}: {
  turnId: string;
  onForwardAgain: () => Promise<MessageKey | null>;
}) {
  const [state, setState] = useState<"idle" | "sending" | "sent">(() =>
    forwardedAgain.has(turnId) ? "sent" : "idle",
  );
  const [failed, setFailed] = useState<MessageKey | null>(null);
  if (state === "sent")
    return (
      <span role="status" className={quietLine}>
        <CheckIcon />
        {t("forward.againSent")}
      </span>
    );
  return (
    <>
      <button
        type="button"
        aria-disabled={state !== "idle"}
        onClick={async () => {
          if (state !== "idle") return;
          setState("sending");
          const why = await onForwardAgain();
          setFailed(why);
          // Once sent it stays done: the forward's new turn follows.
          if (why === null) forwardedAgain.add(turnId);
          setState(why === null ? "sent" : "idle");
        }}
        className={turnAction}
      >
        {state === "sending" ? <Spinner /> : <AgainIcon />}
        {t("forward.again")}
      </button>
      {failed && (
        <span role="alert" className="text-error-fg">
          {t(failed)}
        </span>
      )}
    </>
  );
}

/**
 * Where focus goes back to from a dialog a message's action opened: where it is, unless that is an
 * item of the message's menu, which closes, then the persistent `fallback`, its More actions.
 */
function openerOf(fallback: HTMLElement | null): HTMLElement | null {
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement) || focused.closest('[role="menu"]'))
    return fallback;
  return focused;
}

/**
 * The member's own message's menu, as Slack's ⋯: Use again, Forward message…, then Delete
 * message…, which asks first and says what may live on, from More actions in its toolbar
 * (`button`) and from right-click or Shift+F10 on the message (`items`, for `Message`'s `menu`).
 * Once deleted, focus goes to the line of the message's thread when one stays, else to the
 * transcript it was in; Cancel gives it back to More actions.
 */
export function useMessageMenu(
  itemId: string,
  onDelete: () => Promise<MessageKey | null>,
  /** Forward message…, where the message can be forwarded from, with where focus goes back. */
  onForward?: (opener: HTMLElement | null) => void,
  /** Use again, on the member's message in the conversation. */
  onUseAgain?: () => void,
  onContinue?: () => void,
) {
  const [asking, setAsking] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  // The transcript the message is in, kept as it is confirmed: the message and its More actions can
  // go on the host's event, before the answer.
  const transcript = useRef<HTMLElement | null>(null);
  const forward = onForward && (() => onForward(openerOf(trigger.current)));
  const confirm = () => {
    transcript.current =
      trigger.current?.closest<HTMLElement>("section[tabindex]") ?? null;
    return onDelete();
  };
  const items = (
    <>
      {onContinue && (
        <ThreadItem label={t("thread.reply")} onSelect={onContinue} />
      )}
      {onUseAgain && (
        <MenuItem onSelect={onUseAgain}>
          <AgainIcon />
          {t("message.useAgain")}
          {/* Its key in an empty message box, for the last message. */}
          <span className="ms-auto ps-6 text-fg-3 text-small">
            {t("message.useAgainKey")}
          </span>
        </MenuItem>
      )}
      {forward && <ForwardItem onForward={forward} />}
      <MenuItem danger onSelect={() => setAsking(true)}>
        <TrashIcon />
        {t("message.delete")}
      </MenuItem>
    </>
  );
  return {
    items,
    forward,
    button: <MoreActions items={items} trigger={trigger} />,
    dialog: (
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t("message.deleteTitle")}
        description={t("message.deleteDescription")}
        confirm="message.deleteConfirm"
        working="dialog.deleting"
        danger
        onConfirm={confirm}
        returnFocus={trigger}
        afterConfirm={() =>
          // The branch lines are direct buttons. A shared reply also links back to its
          // source inside the paragraph above it.
          transcript.current?.querySelector<HTMLElement>(
            `[data-message="${itemId}"] > button`,
          ) ?? transcript.current
        }
      />
    ),
  };
}

function ThreadItem({
  label,
  onSelect,
}: {
  label: string;
  onSelect: () => void;
}) {
  return (
    <MenuItem onSelect={onSelect}>
      <ThreadIcon />
      {label}
    </MenuItem>
  );
}

/** Forward message… in a message's More actions and right-click menu; waiting without `onForward`. */
function ForwardItem({ onForward }: { onForward?: () => void }) {
  return (
    <MenuItem waits={!onForward} onSelect={() => onForward?.()}>
      <ForwardIcon />
      {t("forward.message")}
    </MenuItem>
  );
}

/** A message's More actions (⋮ in its toolbar), the menu of `items`. */
function MoreActions({
  items,
  trigger,
}: {
  items: ReactNode;
  trigger?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <DropdownOn
      items={items}
      trigger={
        <IconButton
          ref={trigger}
          toolbar
          shortcut={actionKeys.more}
          label={t("message.more")}
          className="[&>svg]:rotate-90"
        >
          <MoreIcon />
        </IconButton>
      }
    />
  );
}

/**
 * A rule across the transcript's column with a label at its middle, as Slack's: between days, the
 * day (`text-fg-2`), and in a thread pane where unread replies start, New (`strong`, `text-fg`).
 */
export function Divider({
  label,
  strong = false,
}: {
  label: string;
  strong?: boolean;
}) {
  return (
    <div
      className={`reading-column flex items-center gap-3 py-1 font-semibold text-small leading-6 ${strong ? "text-fg" : "text-fg-2"}`}
    >
      <span className="h-px flex-1 bg-line" />
      {label}
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

/** Where a deleted message was, shown while a thread hangs on it. */
export function DeletedMessage() {
  return <p className="message-text text-fg-2">{t("message.deleted")}</p>;
}

// Reply items in order, each run of reasoning, tool calls, cards and background tasks gathered into
// one line with the changes it made; the last run is live while the reply is still coming. A change
// without a run before it, as in a reply saved before runs took them, keeps a line of its own.
function Reply({
  items,
  live,
  timeOf,
  onReadFile,
  agent,
  reveal,
}: {
  items: Item[];
  live: boolean;
  /** How long a run worked, once the reply moved on from it. */
  timeOf: (run: RunItem[]) => string | undefined;
  onReadFile: (fileId: string) => Promise<FileRead>;
  agent: AgentTurns;
  reveal: { itemId: string } | undefined;
}) {
  const parts: (Item | RunItem[])[] = [];
  for (const item of items) {
    const previous = parts.at(-1);
    if (startsRun(item) || (isChange(item) && Array.isArray(previous))) {
      if (Array.isArray(previous)) previous.push(item);
      else parts.push([item]);
    } else parts.push(item);
  }
  return parts.map((part, index) =>
    Array.isArray(part) ? (
      <WorkRun
        key={part[0]?.id}
        items={part}
        live={live && index === parts.length - 1}
        time={timeOf(part)}
        onReadFile={onReadFile}
        servers={agent.servers}
        onLoadServers={agent.onLoadServers}
        onOpenMenu={agent.onOpenMenu}
        cardRow={(item) => (
          <CardRow item={item} agent={agent} onReadFile={onReadFile} />
        )}
        tasks={agent.tasks}
        reveal={reveal}
      />
    ) : (
      <ReplyItem
        key={part.id}
        item={part}
        // A text the reply moved on from is complete, so it shows whole.
        live={live && index === parts.length - 1}
        onReadFile={onReadFile}
        agent={agent}
        reveal={reveal?.itemId === part.id}
      />
    ),
  );
}

// A card or a background task as a row of its run. Each carries its item's ID, as a
// message does, so an Activity row or Show original message opens at it; the chat's search does not look in
// them, so it marks no word there. A card is one quiet line, answered in the request box while
// open; a task opens to its output, and the Background work tab stops it.
function CardRow({
  item,
  agent,
  onReadFile,
}: {
  item: Extract<Item, { type: "request" | "task" }>;
  agent: AgentTurns;
  onReadFile: (fileId: string) => Promise<FileRead>;
}) {
  return (
    <div data-item={item.id} data-unsearched="">
      {item.type === "request" ? (
        <RequestLine
          item={item}
          handlers={agent}
          onAnswer={
            agent.onShowRequest ? () => agent.onShowRequest?.(item.id) : null
          }
          onOpenConnections={() => agent.onOpenMenu("connections")}
          onReadFile={onReadFile}
        />
      ) : (
        <TaskLine item={item} work={agent.tasks} inRun />
      )}
    </div>
  );
}

// One item of a reply that is not work: text with its thread's line, a shared file, or a line that
// says the agent changed its memory or a skill, or that the runner compacted the context.
function ReplyItem({
  item,
  live,
  onReadFile,
  agent,
  reveal,
}: {
  item: Item;
  live: boolean;
  onReadFile: (fileId: string) => Promise<FileRead>;
  agent: AgentTurns;
  /** A search shows this item. */
  reveal: boolean;
}) {
  switch (item.type) {
    case "agentMessage": {
      const thread = live ? undefined : threadOf(item, agent);
      const from = item.fromThread;
      return (
        <div data-message={item.id} className="grid gap-1">
          {from ? (
            <PostedNotice
              id={item.id}
              text={item.text}
              reveal={reveal}
              onOpen={
                agent.threads && !agent.threads.gone(from.threadId)
                  ? () => agent.threads?.onOpen(from.threadId)
                  : null
              }
            />
          ) : (
            <AssistantMessage id={item.id} text={item.text} live={live} />
          )}
          {agent.threads &&
            thread?.map((branch) => (
              <ThreadLine
                key={branch.id}
                thread={branch}
                agent={agent.sender}
                onOpen={() =>
                  item.routine?.threadId === branch.id
                    ? openRun(agent, branch.id, item.routine)
                    : agent.threads?.onOpen(branch.id)
                }
              />
            ))}
        </div>
      );
    }
    case "sharedFile":
      return (
        <SentFiles
          files={[item.file]}
          shared={{ sender: agent.sender, at: item.at ?? null }}
          onRead={onReadFile}
        />
      );
    case "memoryChanged":
    case "skillChanged":
    case "skillNotCleared":
      return <ChangeLine changes={[item]} onOpenMenu={agent.onOpenMenu} />;
    case "compaction":
      return (
        <CompactionLine
          status={item.status}
          nothing={item.nothingToSummarise === true}
        />
      );
    default:
      return null;
  }
}

/**
 * The thread whose line shows under the agent's message: the routine's a quote of its run names, or
 * the one on the message.
 */
function threadOf(
  item: Extract<Item, { type: "agentMessage" }>,
  agent: AgentTurns,
): Thread[] | undefined {
  const links = agent.threads?.on(item.id);
  const owned = item.routine?.threadId;
  const routine = owned && agent.threads?.get(owned);
  return routine ? [routine, ...(links ?? [])] : links;
}

// A routine's mark beside the agent's name on a quote of its run: the routine's icon and name as the
// quote saved them, and Test or Run now for a run the member started.
function RoutineMark({
  name,
  manual,
}: {
  name: string;
  manual?: "test" | "runNow";
}) {
  return (
    <span className="flex min-w-0 items-center gap-1 text-fg-2 text-small [&>svg]:size-3.5">
      <RoutineIcon />
      <span className="sr-only">{t("routines.summaryLabel")}</span>
      <span className="truncate">{name}</span>
      {manual && (
        <span className="flex-none">
          ·{" "}
          {t(manual === "runNow" ? "routines.manualRunNow" : "routines.manual")}
        </span>
      )}
    </span>
  );
}

// Where the runner condensed the chat's earlier part for the model during a turn, after a
// breathing dot while the summary is written, then its outcome (`compactionWords`). The chat above
// stays as it was.
function CompactionLine({
  status,
  nothing,
}: {
  status: Extract<Item, { type: "compaction" }>["status"];
  nothing: boolean;
}) {
  return (
    <p className={quietLine}>
      <StatusMark status={status} />
      {compactionWords(status, nothing)}
    </p>
  );
}

/**
 * A compaction's words: Compacting context… while the summary is written, then that it finished,
 * that a Compact found nothing to summarise yet, or that it was not done, after a failure or a Stop.
 */
function compactionWords(
  status: Extract<Item, { type: "compaction" }>["status"],
  nothing: boolean,
): string {
  return t(
    status === "running"
      ? "line.compacting"
      : status === "failed"
        ? "line.notCompacted"
        : nothing
          ? "line.nothingToSummarise"
          : "line.compacted",
  );
}

// How a turn ended: interrupted (with the agent host restarted for a lost process), failed with the
// reason, or cut off at the model's output limit, or that the reply had no text; a Stop says
// nothing. Edit and send again for a turn that did not complete. Copy text is in the message's
// toolbar. A turn that ends while shown fades it in (`fadeIn`).
function TurnEnd({
  turn,
  onNew,
  fadeIn,
  replyText,
  prompt,
  onForwardAgain,
  hasDraft,
  onRetryPrompt,
}: {
  turn: Turn;
  fadeIn: boolean;
  onNew?: () => void;
  replyText: string;
  prompt: string | null;
  /** The turn's message is a forward: sent again from itself, its card held by no message box. */
  onForwardAgain?: () => Promise<MessageKey | null>;
  hasDraft: boolean;
  onRetryPrompt: (text: string, replace: boolean) => void;
}) {
  // A Compact turn says its own outcome and points back to Compact rather than to sending a message.
  const compact = isCompact(turn);
  return (
    <div
      className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-fg-2 text-small ${fadeIn ? "animate-status-in" : ""}`}
    >
      {turn.status === "failed" && (
        <p className={errorBox}>
          <ErrorIcon />
          <span>
            <strong className="me-2 font-semibold text-error-fg">
              {t(compact ? "turn.compactFailed" : "turn.failed")}
            </strong>
            {t((compact ? compactErrorKey : turnErrorKey)[turn.error.code])}
            {turn.error.code === "context_too_long" && onNew && (
              <button
                type="button"
                className={turnAction}
                onClick={() => onNew()}
              >
                <ThreadIcon />
                {t("thread.newThread")}
              </button>
            )}
          </span>
        </p>
      )}
      {/* A Stop is the member's own and says nothing; a lost turn is one they must send again,
          so it takes the error mark. */}
      {turn.status === "interrupted" && turn.reason !== "user_cancelled" && (
        <span className="inline-flex items-center gap-2 font-medium">
          <ErrorIcon />
          {t("turn.interrupted")}
          {turn.reason === "process_lost" && (
            <span className="font-normal">
              <span aria-hidden="true">· </span>
              {t("host.restarted")}
            </span>
          )}
        </span>
      )}
      {turn.status === "completed" && turn.incomplete && (
        <span className="font-medium">
          {t(incompleteLabel[turn.incomplete.reason])}
        </span>
      )}
      {turn.status === "completed" &&
        replyText === "" &&
        endShows(turn, "") &&
        !turn.incomplete && <span>{t("chat.noReplyText")}</span>}
      {turn.status !== "completed" && onForwardAgain && (
        <ForwardAgain turnId={turn.id} onForwardAgain={onForwardAgain} />
      )}
      {turn.status !== "completed" && prompt !== null && !onForwardAgain && (
        <RecoverPrompt
          label="chat.retryPrompt"
          text={prompt}
          hasDraft={hasDraft}
          onRestore={onRetryPrompt}
        />
      )}
    </div>
  );
}

// The member's words exactly as sent, in the message's text column (no bubble, as Slack's):
// escaped, selectable, wrapped, newlines kept; the files sent with them below. A message the host
// saved as a file shows its preview with Show the whole message, which reads the file in its place.
export function UserMessage({
  id,
  text,
  file,
  attachments,
  forwarded,
  at,
  onReadFile,
  note,
  reveal = false,
}: {
  /** The message's item, which the chat's search finds it by. */
  id?: string;
  text: string;
  /** The whole message, when `text` is its preview. */
  file?: AgentFile;
  attachments?: SentFile[];
  /** The message it forwards, after the note, holding `attachments`. */
  forwarded?: ForwardedMessage;
  /** When it was sent, for the viewer's header; unknown for one sent during the reply. */
  at?: number;
  onReadFile?: (fileId: string) => Promise<FileRead>;
  /** A line below it, such as that it was sent during the reply. */
  note?: string;
  /** The chat's search shows it: a long message's whole text loads, for a match past the preview. */
  reveal?: boolean;
}) {
  const member = useMemberSender();
  const whole = useWholeText(
    file,
    onReadFile,
    "chat.showWhole",
    "chat.loadFailed",
  );
  const wanted = reveal && whole.text === null && !whole.failed;
  const load = useRef(whole.load);
  load.current = whole.load;
  useEffect(() => {
    if (wanted) void load.current?.();
  }, [wanted]);
  return (
    <div className="grid justify-items-start gap-1">
      <p
        data-item={id}
        // The preview of a long message, whose whole text may hold a search match.
        data-partial={
          file !== undefined && whole.text === null && !whole.failed
            ? ""
            : undefined
        }
        className="select-text justify-self-stretch whitespace-pre-wrap message-text [overflow-wrap:anywhere]"
      >
        {whole.text ?? text}
      </p>
      {whole.control}
      {forwarded && onReadFile && (
        <ForwardedCard
          card={forwarded}
          files={attachments ?? []}
          // A file opened from the card is the forward's, sent then and here.
          shared={{ sender: member, at: at ?? null }}
          onReadFile={onReadFile}
        />
      )}
      {!forwarded && attachments && onReadFile && (
        <SentFiles
          files={attachments}
          shared={{ sender: member, at: at ?? null }}
          onRead={onReadFile}
        />
      )}
      {note && <p className="text-fg-2 text-small">{note}</p>}
    </div>
  );
}

function AssistantMessage({
  id,
  text,
  live,
}: {
  /** The reply's item, which the chat's search finds it by. */
  id: string;
  text: string;
  live: boolean;
}) {
  return (
    <div data-item={id}>
      <ReplyMarkdown text={text} live={live} />
    </div>
  );
}

// A reply's text as its blocks: those that can no longer change (`settledBreaks`) are lexed and
// rendered once, and while the reply streams only the last renders again as text arrives, so a
// long reply costs each frame no more than a short one. The block being written sits in the same
// list as the settled ones, keyed by its place. An ended reply is lexed whole, so a reference link
// finds its definition, and its tokens go on the same blocks (`blockTokens`); a block whose tokens
// did not change keeps what it rendered. So no element is replaced as a block settles or the turn
// ends, and where one is after all, as a paragraph that a setext underline makes a heading, a
// selection's end in it is put back at its place in the text from its block on.
function ReplyMarkdown({ text: whole, live }: { text: string; live: boolean }) {
  // A live reply shows at an even pace, its newest words fading in (`streamReveal.ts`).
  const text = usePacedText(whole, live);
  const settled = useRef({
    prefix: "",
    blocks: [] as { text: string; tokens: Token[] | null }[],
  });
  if (!text.startsWith(settled.current.prefix))
    settled.current = { prefix: "", blocks: [] };
  const { prefix, blocks } = settled.current;
  let end = prefix.length;
  // Only a reply still streaming is lexed block by block.
  const added = settledBreaks(text, end).map((at) => {
    const block = text.slice(end, at);
    end = at;
    return { text: block, tokens: live ? lexer(block) : null };
  });
  if (added.length > 0)
    settled.current = {
      prefix: text.slice(0, end),
      blocks: [...blocks, ...added],
    };
  const rest = text.slice(end);
  // What the last render showed, which an ended reply keeps where its tokens are the same.
  const last = useRef<(Token[] | null)[]>([]);
  const ended = useMemo(
    () =>
      live
        ? null
        : blockTokens(text, [
            ...settled.current.blocks.map((block) => block.text),
            rest,
          ]).map((group, index) => {
            const before = last.current[index] ?? null;
            return JSON.stringify(group) === JSON.stringify(before)
              ? before
              : group;
          }),
    [text, live, rest],
  );
  const shown: (Token[] | null)[] = ended ?? [
    ...settled.current.blocks.map((block) => block.tokens ?? lexer(block.text)),
    lexer(settleStreamingMarkdown(rest)),
  ];
  last.current = shown;
  const box = useRef<HTMLDivElement>(null);
  useRevealFade(box, text.length, live);
  // Read before this render's blocks replace anything; put back once they have.
  const selected = selectionIn(box.current);
  useLayoutEffect(() => {
    if (selected && box.current) keepSelection(box.current, selected);
  });
  return (
    <div ref={box} className="grid gap-2">
      {shown.map(
        (tokens, index) =>
          // biome-ignore lint/suspicious/noArrayIndexKey: blocks only ever join at the end, so their place is their identity
          tokens && <MarkdownTokens key={index} tokens={tokens} />,
      )}
    </div>
  );
}

/**
 * One end of a selection: its node and offset and, inside the reply, the block it is in and its
 * place in that block's text.
 */
type SelectionEnd = {
  node: Node;
  offset: number;
  block: Element | null;
  at: number;
};

/** The selection's ends, when it touches `box`. */
function selectionIn(
  box: HTMLElement | null,
): [SelectionEnd, SelectionEnd] | null {
  const selection = getSelection();
  if (!box || !selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (range.collapsed || !range.intersectsNode(box)) return null;
  const end = (node: Node, offset: number): SelectionEnd => {
    const block = [...box.children].find((child) => child.contains(node));
    if (!block) return { node, offset, block: null, at: 0 };
    const before = document.createRange();
    before.setStart(block, 0);
    before.setEnd(node, offset);
    return { node, offset, block, at: before.toString().length };
  };
  return [
    end(range.startContainer, range.startOffset),
    end(range.endContainer, range.endOffset),
  ];
}

/**
 * Puts back a selection this render's blocks moved. An end whose node is still there stays at its
 * offset there, which a text node rewritten with more streamed text had reset; an end whose node
 * was replaced goes to its place in the text from its block on, which a block that settled into
 * two goes on into. Text before its block, such as a link that found its definition, moves neither.
 */
function keepSelection(box: HTMLElement, ends: [SelectionEnd, SelectionEnd]) {
  const selection = getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  if (
    range?.startContainer === ends[0].node &&
    range.startOffset === ends[0].offset &&
    range.endContainer === ends[1].node &&
    range.endOffset === ends[1].offset
  )
    return;
  const point = (end: SelectionEnd): [Node, number] | null => {
    const { node, offset, block } = end;
    if (node.isConnected && (block === null || block.contains(node)))
      return [
        node,
        Math.min(
          offset,
          node instanceof Text ? node.length : node.childNodes.length,
        ),
      ];
    if (!block || block.parentNode !== box) return null;
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    walker.currentNode = block;
    let left = end.at;
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const length = (text as Text).length;
      if (left <= length) return [text, left];
      left -= length;
    }
    return [box, box.childNodes.length];
  };
  const start = point(ends[0]);
  const finish = point(ends[1]);
  if (!start || !finish) return;
  const kept = document.createRange();
  kept.setStart(...start);
  kept.setEnd(...finish);
  selection?.removeAllRanges();
  selection?.addRange(kept);
}

// Retry prompt or Restore prompt: puts a prompt back into the message box. An empty box takes it
// at once; a box with a draft first asks whether to keep that draft, copy the recovered text, or
// replace the draft, which the app keeps as a recovery copy that Restore earlier draft brings back.
export function RecoverPrompt({
  label,
  text,
  hasDraft,
  onRestore,
  draft = false,
}: {
  label: MessageKey;
  /** The recovered prompt. */
  text: string;
  /** It is an earlier draft, not a message that was sent, as its menu says. */
  draft?: boolean;
  /** The message box holds a draft now. */
  hasDraft: boolean;
  /** `replace` is true when the draft it replaces is to be kept as the recovery copy. */
  onRestore: (text: string, replace: boolean) => void;
}) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (result === null) return;
    const timer = setTimeout(() => setResult(null), 2000);
    return () => clearTimeout(timer);
  }, [result]);

  function copy(value: string) {
    navigator.clipboard.writeText(value).then(
      () => setResult("copied"),
      () => setResult("failed"),
    );
  }

  const content = (
    <>
      <AgainIcon />
      {t(label)}
    </>
  );
  return (
    <span className="inline-flex items-center gap-1">
      {!hasDraft ? (
        <button
          type="button"
          onClick={() => onRestore(text, false)}
          className={turnAction}
        >
          {content}
        </button>
      ) : (
        <Menu.Root modal={false}>
          <Menu.Trigger className={turnAction}>{content}</Menu.Trigger>
          <Menu.Portal>
            <Menu.Content
              align="start"
              sideOffset={4}
              collisionPadding={menuPadding}
              className={menuContent}
            >
              <Menu.Label className="px-3 pt-2 pb-1 font-semibold text-fg-2 text-small">
                {t("recover.hasDraft")}
              </Menu.Label>
              <Menu.Item
                className={`${menuItem} h-auto whitespace-normal py-1.5`}
                onSelect={() => onRestore(text, true)}
              >
                <span className="grid">
                  <span>
                    {t(draft ? "recover.replaceDraft" : "recover.replace")}
                  </span>
                  <span className="text-fg-2 text-small">
                    {t("recover.replaceKeepsCopy")}
                  </span>
                </span>
              </Menu.Item>
              <Menu.Item className={menuItem} onSelect={() => copy(text)}>
                {t(draft ? "recover.copyDraft" : "recover.copy")}
              </Menu.Item>
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      )}
      <span role="status" className="text-small">
        {result === "copied" && (
          <span className="text-fg-2">{t("chat.copied")}</span>
        )}
        {result === "failed" && (
          <span className="inline-flex items-center gap-1 text-error-fg">
            <ErrorIcon />
            {t("chat.copyFailed")}
          </span>
        )}
      </span>
    </span>
  );
}
