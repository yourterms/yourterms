// What a tool call's row says, per tool: one display entry per built-in tool, as OpenClaw's
// tool-display table and Hermes desktop's per-tool icon and titles give it, with an icon and a
// running and a done verb, and what the call worked on as the runner names it (`target`: the file,
// the query, the command's description). A connector's call carries the connector's own name and
// icon with the tool's title, "Linear · Search issues", as ChatGPT labels an app's call with its
// name and icon and Hermes words an MCP call. Reading a skill's SKILL.md is "Used the skill
// ⟨name⟩", not "Read a file". A tool without an entry gets the plug and the runner's title, as
// OpenClaw's and Hermes's fallback for tools they do not know.
import type { Item, McpServer, TaskItem, Turn } from "@yourterms/protocol";
import type { ComponentType } from "react";
import {
  CloseIcon,
  ConnectionIcon,
  DownloadIcon,
  FileIcon,
  FilePlusIcon,
  GlobeIcon,
  ImageIcon,
  MemoryIcon,
  PencilIcon,
  QuestionIcon,
  RoutineIcon,
  SearchIcon,
  SendIcon,
  ShareIcon,
  SkillIcon,
  StopTaskIcon,
  TerminalIcon,
  ThreadIcon,
} from "../icons.tsx";
import { type MessageKey, t } from "../messages.ts";

export type ToolCall = Extract<Item, { type: "toolCall" }>;
export type Work = Extract<Item, { type: "toolCall" | "reasoning" }>;

/** A line that says the agent changed its memory or a skill. */
export type Change = Extract<
  Item,
  { type: "memoryChanged" | "skillChanged" | "skillNotCleared" }
>;

export function isChange(item: Item): item is Change {
  return (
    item.type === "memoryChanged" ||
    item.type === "skillChanged" ||
    item.type === "skillNotCleared"
  );
}

/**
 * What a run of work holds (no tool has a rendering of its own): reasoning and tool calls, the
 * changes they made, the cards the agent asked and the background tasks it started.
 */
export type RunItem =
  | Work
  | Change
  | Extract<Item, { type: "request" | "task" }>;

function hasSave(item: RunItem): item is Change & { learningId: number } {
  return "learningId" in item && item.learningId !== undefined;
}

// A review can report several changes for one save. A run can contain several
// independent saves. Only changes the host tied to history can offer Undo.
export function learningSaves(items: RunItem[]) {
  return Map.groupBy(items.filter(hasSave), (item) => item.learningId);
}

/**
 * What starts a run of work, or joins the one before (no tool has a rendering of its own):
 * reasoning, a tool call, a card the agent asked, a background task it started. A change joins
 * the run before it.
 */
export function startsRun(item: Item): item is RunItem {
  return (
    item.type === "toolCall" ||
    item.type === "reasoning" ||
    item.type === "request" ||
    item.type === "task"
  );
}

/**
 * How long a run worked, among the turn's items as shown: the turn's first run, once the turn has
 * ended, the whole turn, as Codex's "Worked for" line; any other from its first item's start to
 * the start of what follows it, or to the turn's end. Unknown while nothing follows a run of
 * a turn still running, and for items stored before they carried when they started.
 */
export function runTime(
  run: RunItem[],
  shown: Item[],
  turn: Turn,
): string | undefined {
  const first = run[0];
  const last = run.at(-1);
  if (first === undefined || last === undefined) return undefined;
  const ended = turn.status !== "inProgress";
  if (ended && first.id === shown.find(startsRun)?.id)
    return duration(turn.completedAt - turn.startedAt);
  const after = shown[shown.indexOf(last) + 1];
  // An item stored before items carried their start has none, and 0 is no time either.
  const end = after ? after.at : ended ? turn.completedAt : undefined;
  return !first.at || !end ? undefined : duration(end - first.at);
}

/** How long something worked, as Codex says it: 19s, 1m 9s, 1h 5m. */
export function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

type Display = {
  icon: ComponentType;
  running: MessageKey;
  done: MessageKey;
  /** A failure in its own words, "Couldn't read a file" or "Command failed", never as done. */
  failed: MessageKey;
  /**
   * The verbs alone, for a tool whose target is what the verb acts on, a file: "Reading
   * notes.md" rather than "Reading a file notes.md". Any other target follows after `·`.
   */
  on?: { running: MessageKey; done: MessageKey; failed: MessageKey };
};

/** The host's tools (apps/runner/src/tools.ts, `hostTools`), by name. */
const displays: Record<string, Display> = {
  shell: {
    icon: TerminalIcon,
    running: "tool.shell.running",
    done: "tool.shell.done",
    failed: "tool.shell.failed",
  },
  folder_rules: {
    icon: FileIcon,
    running: "tool.folderRules.running",
    done: "tool.folderRules.done",
    failed: "tool.folderRules.failed",
  },
  read_file: {
    icon: FileIcon,
    running: "tool.readFile.running",
    done: "tool.readFile.done",
    failed: "tool.readFile.failed",
    on: {
      running: "tool.readFile.runningOn",
      done: "tool.readFile.doneOn",
      failed: "tool.readFile.failedOn",
    },
  },
  write_file: {
    icon: FilePlusIcon,
    running: "tool.writeFile.running",
    done: "tool.writeFile.done",
    failed: "tool.writeFile.failed",
    on: {
      running: "tool.writeFile.runningOn",
      done: "tool.writeFile.doneOn",
      failed: "tool.writeFile.failedOn",
    },
  },
  edit_file: {
    icon: PencilIcon,
    running: "tool.editFile.running",
    done: "tool.editFile.done",
    failed: "tool.editFile.failed",
    on: {
      running: "tool.editFile.runningOn",
      done: "tool.editFile.doneOn",
      failed: "tool.editFile.failedOn",
    },
  },
  share_file: {
    icon: ShareIcon,
    running: "tool.shareFile.running",
    done: "tool.shareFile.done",
    failed: "tool.shareFile.failed",
    on: {
      running: "tool.shareFile.runningOn",
      done: "tool.shareFile.doneOn",
      failed: "tool.shareFile.failedOn",
    },
  },
  view_image: {
    icon: ImageIcon,
    running: "tool.viewImage.running",
    done: "tool.viewImage.done",
    failed: "tool.viewImage.failed",
    on: {
      running: "tool.viewImage.runningOn",
      done: "tool.viewImage.doneOn",
      failed: "tool.viewImage.failedOn",
    },
  },
  web_search: {
    icon: GlobeIcon,
    running: "tool.webSearch.running",
    done: "tool.webSearch.done",
    failed: "tool.webSearch.failed",
  },
  search_chats: {
    icon: SearchIcon,
    running: "tool.searchChats.running",
    done: "tool.searchChats.done",
    failed: "tool.searchChats.failed",
  },
  search_skills: {
    icon: SkillIcon,
    running: "tool.searchSkills.running",
    done: "tool.searchSkills.done",
    failed: "tool.searchSkills.failed",
  },
  read_chat_item: {
    icon: ThreadIcon,
    running: "tool.readChatItem.running",
    done: "tool.readChatItem.done",
    failed: "tool.readChatItem.failed",
  },
  post_to_chat: {
    icon: SendIcon,
    running: "tool.postToChat.running",
    done: "tool.postToChat.done",
    failed: "tool.postToChat.failed",
  },
  // A question and a Connect card are their card's row in the run (RequestCard.tsx); these rows
  // show only a call whose card could not open.
  ask_user: {
    icon: QuestionIcon,
    running: "tool.askUser.running",
    done: "tool.askUser.done",
    failed: "tool.askUser.failed",
  },
  withdraw_card: {
    icon: CloseIcon,
    running: "tool.withdrawCard.running",
    done: "tool.withdrawCard.done",
    failed: "tool.withdrawCard.failed",
  },
  connect_server: {
    icon: ConnectionIcon,
    running: "tool.connectServer.running",
    done: "tool.connectServer.done",
    failed: "tool.connectServer.failed",
  },
  save_routine: {
    icon: RoutineIcon,
    running: "tool.saveRoutine.running",
    done: "tool.saveRoutine.done",
    failed: "tool.saveRoutine.failed",
  },
  list_routines: {
    icon: RoutineIcon,
    running: "tool.listRoutines.running",
    done: "tool.listRoutines.done",
    failed: "tool.listRoutines.failed",
  },
  delete_routine: {
    icon: RoutineIcon,
    running: "tool.deleteRoutine.running",
    done: "tool.deleteRoutine.done",
    failed: "tool.deleteRoutine.failed",
  },
  describe_tool: {
    icon: FileIcon,
    running: "tool.describeTool.running",
    done: "tool.describeTool.done",
    failed: "tool.describeTool.failed",
  },
  help: {
    icon: QuestionIcon,
    running: "tool.help.running",
    done: "tool.help.done",
    failed: "tool.help.failed",
  },
  stop_task: {
    icon: StopTaskIcon,
    running: "tool.stopTask.running",
    done: "tool.stopTask.done",
    failed: "tool.stopTask.failed",
  },
  memory: {
    icon: MemoryIcon,
    running: "tool.memory.running",
    done: "tool.memory.done",
    failed: "tool.memory.failed",
  },
  skill: {
    icon: SkillIcon,
    running: "tool.skill.running",
    done: "tool.skill.done",
    failed: "tool.skill.failed",
  },
  install_skill: {
    icon: DownloadIcon,
    running: "tool.installSkill.running",
    done: "tool.installSkill.done",
    failed: "tool.installSkill.failed",
  },
};

/**
 * A connector as its rows name it: the title it gives itself, with the name the member gave it
 * beside it unless the two are exactly the same, so two connectors that brand themselves alike stay
 * apart (code review), `linear-work` and `linear_work` behind "Linear Work" too (code review 2).
 */
function connectorOf({ name, title }: NonNullable<ToolCall["server"]>): string {
  if (title === undefined || title === name) return name;
  return t("tool.connectorNamed", { title, name });
}

/** The tool's entry; a name the model made up, such as `constructor`, has none. */
function displayOf(tool: string): Display | undefined {
  return Object.hasOwn(displays, tool) ? displays[tool] : undefined;
}

/**
 * A call's row: the verb in its state (running, done, failed, stopped or interrupted) and its
 * target. Only a call that succeeded reads as done; a failure says "Couldn't …", as Claude Code
 * and Codex word one, except a command's, "Command failed", true both of one Bash could not start
 * (126, 127) and of one that ran and returned an error; a stop or a lost runner say so in
 * the label.
 */
export type ToolRow = {
  /** A drawn icon, or a connector's own as an image URL. */
  icon: ComponentType | string;
  label: string;
  /** What the call worked on, in ink after the label; null when the tool names nothing. */
  target: string | null;
  /** The target is what the label's verb acts on, so no `·` stands between them. */
  joined: boolean;
};

/**
 * A kind's label in each state but stopped and interrupted, which follow from `doing`, the running
 * label in our words (a connector's own status text cannot take "Stopped" before it).
 */
type Forms = { running: string; done: string; failed: string; doing?: string };

function labelOf(status: ToolCall["status"], forms: Forms): string {
  // "Reading a file" becomes "Stopped reading a file".
  const doing = forms.doing ?? forms.running;
  const action = doing.charAt(0).toLowerCase() + doing.slice(1);
  switch (status) {
    case "running":
      return forms.running;
    case "completed":
      return forms.done;
    case "failed":
      return forms.failed;
    case "cancelled":
      return t("tool.stoppedDoing", { action });
    case "interrupted":
      return t("tool.interruptedDoing", { action });
  }
}

/** `servers` are the agent's, as last read, for a connector's icon; undefined until read. */
export function toolRow(call: ToolCall, servers?: McpServer[]): ToolRow {
  const { icon, forms, target, joined } = describe(call, servers);
  return { icon, label: labelOf(call.status, forms), target, joined };
}

function describe(
  call: ToolCall,
  servers: McpServer[] | undefined,
): Omit<ToolRow, "label"> & { forms: Forms } {
  if (call.server) {
    const { id, tool, invoking, invoked } = call.server;
    const named = { name: connectorOf(call.server), tool };
    // The server's own status text when it gives one, as ChatGPT, Codex and Grok Bot show it.
    const status = (text: string) =>
      t("tool.connector.status", { name: named.name, status: text });
    return {
      icon: servers?.find((server) => server.id === id)?.icon ?? ConnectionIcon,
      forms: {
        running: invoking
          ? status(invoking)
          : t("tool.connector.running", named),
        done: invoked ? status(invoked) : t("tool.connector.done", named),
        failed: t("tool.connector.failed", named),
        doing: t("tool.connector.running", named),
      },
      target: null,
      joined: false,
    };
  }
  if (call.skill !== undefined) {
    const named = { name: call.skill };
    return {
      icon: SkillIcon,
      forms: {
        running: t("tool.skillRead.running", named),
        done: t("tool.skillRead.done", named),
        failed: t("tool.skillRead.failed", named),
      },
      target: null,
      joined: false,
    };
  }
  const display = displayOf(call.tool);
  if (display === undefined)
    return {
      icon: ConnectionIcon,
      forms: {
        running: t("tool.other.running", { name: call.tool }),
        done: call.title,
        failed: t("tool.other.failed", { name: call.tool }),
      },
      target: null,
      joined: false,
    };
  const target = call.target ?? null;
  const verbs = target !== null ? display.on : undefined;
  return {
    icon: display.icon,
    forms: {
      running: t(verbs?.running ?? display.running),
      done: unchanged(call)
        ? t("tool.memory.unchanged")
        : t(verbs?.done ?? display.done),
      failed: t(verbs?.failed ?? display.failed),
    },
    target,
    joined: verbs !== undefined,
  };
}

/**
 * A save to memory that changed nothing: the `memory` tool's own outcome says so ("No change",
 * apps/runner/src/memory.ts), one per call, so calls running at once never take each other's.
 */
function unchanged(call: ToolCall): boolean {
  return (
    call.tool === "memory" &&
    call.status === "completed" &&
    call.result === "No change"
  );
}

/** A run's line once the reply moved on. */
export type RunSummary = {
  label: string;
  /** The skills the run saved that may still hold something the member asked to forget. */
  notCleared: string[];
};

/**
 * A finished run's line says its outcome, never what it holds, as Codex's "Worked for 2m 5s"
 * and ChatGPT's "Thought for 16 seconds": how long it worked (`time`), with no mark before it
 * and no count of failed or stopped calls, whose own rows inside say so; only a skill it saved
 * that may still hold what the member asked to forget is said, a warning the member acts on.
 * "Worked" alone when its time is not known, as for work stored before items carried when they
 * started.
 */
export function runSummary(
  items: RunItem[],
  time: string | undefined,
): RunSummary {
  const label =
    time === undefined
      ? t("work.worked")
      : t("work.workedFor", { duration: time });
  const notCleared = items.flatMap((item) =>
    item.type === "skillNotCleared" ? [item.name] : [],
  );
  return { label, notCleared };
}

/**
 * What follows a call's label after `·`: a success's summary or what went wrong; a stop is in the
 * label. Nothing for a command's exit code 0, a save to memory or a post to the chat, whose label
 * says the outcome already ("Posted to the chat" once, not twice).
 */
export function outcomeOf(call: ToolCall): string | null {
  switch (call.status) {
    case "completed":
      return ["shell", "memory", "post_to_chat"].includes(call.tool)
        ? null
        : call.result;
    case "failed":
      return call.error ?? t("tool.failed");
    default:
      return null;
  }
}

/**
 * A turn's items with each change and background task the host names a call for (`callId`) moved
 * to just after that call, so it joins the call's run, and a change its row, even when a card, a
 * shared file or text came between the call's start and the item, which follows it (code review).
 */
export function placeChanges(items: Item[]): Item[] {
  const calls = new Set(
    items.flatMap((item) => (item.type === "toolCall" ? [item.id] : [])),
  );
  const made = (item: Item) =>
    (isChange(item) || item.type === "task") &&
    item.callId !== undefined &&
    calls.has(item.callId);
  const byCall = Map.groupBy(
    items.filter(made) as (Change | Extract<Item, { type: "task" }>)[],
    (item) => item.callId,
  );
  return items.flatMap((item) =>
    made(item) ? [] : [item, ...(byCall.get(item.id) ?? [])],
  );
}

/**
 * One line of an opened run: a call or reasoning with the changes it made and the background task
 * it started or moved there, a card, a background task alone, or a change alone.
 */
type RunEntry = {
  item: RunItem;
  changes: Change[];
  task?: TaskItem;
};

/**
 * An opened run's lines. Older changes without a save ID join the call the host named as
 * their maker (`callId`) or keep a line of their own when no call matches.
 * A background task joins the call that started it or moved it there, so a job is one row, the call's, which says the
 * task's words as everywhere else (`taskState`) and keeps the
 * call's details and its place, open or not, as the command moves to the background.
 */
export function runEntries(items: RunItem[]): RunEntry[] {
  const entries: RunEntry[] = [];
  for (const item of items) {
    // Saves with actions keep their own line even with the run closed.
    if (hasSave(item)) continue;
    const maker =
      isChange(item) || item.type === "task"
        ? entries.find((entry) => entry.item.id === item.callId)
        : undefined;
    if (maker && isChange(item)) maker.changes.push(item);
    else if (maker && item.type === "task") maker.task = item;
    else entries.push({ item, changes: [] });
  }
  return entries;
}

/**
 * What a live run's one line names: the first call still running (the calls of one step all start
 * at once), else its latest item, a call or reasoning.
 */
export function runNow(items: Work[]): Work | undefined {
  return (
    items.find(
      (item) => item.type === "toolCall" && item.status === "running",
    ) ?? items.at(-1)
  );
}

/**
 * What a run waits on to read the agent's servers again: each of its calls to a connector the app
 * has no icon for (unread, missing from the list, or listed without one), with its status. A call
 * that starts or ends changes it, so the run reads again once the call has run, by when the host
 * has connected and stored what the server gave (code review 2: a read during a reconnection came
 * back before the icon was stored). Empty when the run needs no read.
 */
export function iconsToRead(
  items: Work[],
  servers: McpServer[] | undefined,
): string {
  return items
    .flatMap((item) =>
      item.type === "toolCall" &&
      item.server &&
      !servers?.find((server) => server.id === item.server?.id)?.icon
        ? [`${item.id}:${item.status}`]
        : [],
    )
    .join(" ");
}

/**
 * What a background task says of how it is now, in the same words wherever it shows:
 * its row in the run and on the Background work tab, and the line of the wake that reports its end.
 */
export function taskState(task: TaskItem): MessageKey {
  switch (task.status) {
    case "running":
      return "task.running";
    case "completed":
      return "task.completed";
    case "failed":
      return task.exitCode === null ? "task.failed" : "task.failedCode";
    case "lost":
      if (task.kind === "serverCall") return "task.callLost";
      return task.unconfirmedStop ? "task.lostRunning" : "task.lost";
    case "stopped":
      switch (task.stoppedBy) {
        case "agent":
          return "task.stoppedByAgent";
        case "time_limit":
          return "task.timeLimit";
        case "output_limit":
          return "task.outputLimit";
        case "idle_limit":
          return "task.idleLimit";
        case "archived":
          return "task.archived";
        default:
          return "task.stoppedByUser";
      }
  }
}
