// The member's agents as the window lists them: the primary agent first, then the member's pinned
// agents, then the others, each group by the latest activity of its chats first; hidden and
// archived agents apart, at the end. Each agent's statuses come from its threads, each its own, and
// its failed mark.
import {
  type Agent,
  type AgentColor,
  agentColor,
  type Thread,
  type Turn,
} from "@yourterms/protocol";
import { waitingIn } from "./chat/waiting.ts";
import { t } from "./messages.ts";

/**
 * What an agent is doing, each status apart: its chat's unread messages, what waits on the
 * member, of which the cards asking for its approval (Connect cards) and the questions, its chat's
 * newest unread message failed, a turn running, background work.
 */
export type AgentStatus = {
  /** Its chat's unread messages, the host's count. */
  unread: number;
  /** Its open requests: its chat's `waitingIn` and its sign-ins, together. */
  waiting: number;
  /** Its connections that need the member to sign in again. */
  signIns: number;
  approvals: number;
  questions: number;
  failed: boolean;
  working: boolean;
  runningTasks: number;
};

/** An agent with its chat (once the thread list has it) and its statuses. */
export type ListedAgent = {
  agent: Agent;
  chat: Thread | null;
  status: AgentStatus;
};

/** An agent's statuses, from its threads that are not archived and its chat's marks. */
export function statusOf(
  agent: Pick<Agent, "failed" | "chatId" | "unread" | "signIns">,
  threads: Thread[],
): AgentStatus {
  const chat = threads.find(({ id }) => id === agent.chatId);
  const waiting = chat && waitingIn(chat, threads);
  const status = {
    unread: agent.unread,
    waiting: agent.signIns + (waiting ? waiting.messages + waiting.threads : 0),
    signIns: agent.signIns,
    approvals: 0,
    questions: 0,
    failed: agent.failed,
    working: false,
    runningTasks: 0,
  };
  for (const thread of threads) {
    if (thread.archived) continue;
    status.working ||= thread.activeTurnId !== null;
    status.approvals += thread.openCards - thread.openQuestions;
    status.questions += thread.openQuestions;
    status.runningTasks += thread.runningTasks;
  }
  return status;
}

/**
 * The row's one count badge (Slack's mention badge): what is for the member, its chat's
 * unread messages and its open requests together.
 */
export function badgeOf(status: Pick<AgentStatus, "unread" | "waiting">) {
  return status.unread + status.waiting;
}

/**
 * The statuses that apply, in words, for the row's tooltip and accessible name: the badge's count,
 * which then comes apart again: the unread messages, needs your approval, the questions,
 * failed, working, background work.
 */
export function statusWords(status: AgentStatus): string[] {
  const count = { count: String(status.questions) };
  return [
    status.unread > 0 &&
      t(status.unread === 1 ? "agent.unreadMessage" : "agent.unreadMessages", {
        count: String(status.unread),
      }),
    status.waiting > 0 && t("agent.waiting", { count: String(status.waiting) }),
    status.approvals > 0 && t("agent.needsApproval"),
    status.signIns > 0 && t("agent.needsSignIn"),
    status.questions > 0 &&
      t(status.questions === 1 ? "agent.question" : "agent.questions", count),
    status.failed && t("agent.failed"),
    status.working && t("agent.working"),
    status.runningTasks > 0 &&
      t("agent.inBackground", { count: String(status.runningTasks) }),
  ].filter((words) => typeof words === "string");
}

/**
 * The agents in the list's order, in three groups: those in the list, the hidden ones and the
 * archived ones. The list starts with the primary agent, which the host keeps from being hidden;
 * each group is pinned first, then by its chat's latest activity, newest first.
 */
export function arrange(
  agents: Agent[],
  threads: Thread[],
): { listed: ListedAgent[]; hidden: ListedAgent[]; archived: ListedAgent[] } {
  // One pass over the threads, so the work grows with the threads once, not once per agent.
  const byAgent = new Map<string, Thread[]>();
  for (const thread of threads) {
    const own = byAgent.get(thread.agentId);
    if (own) own.push(thread);
    else byAgent.set(thread.agentId, [thread]);
  }
  const rows = agents.map((agent) => {
    const own = byAgent.get(agent.id) ?? [];
    return {
      agent,
      chat: own.find(({ id }) => id === agent.chatId) ?? null,
      status: statusOf(agent, own),
    };
  });
  const activity = ({ agent, chat }: ListedAgent) =>
    chat?.lastActivityAt ?? agent.createdAt;
  rows.sort(
    (a, b) =>
      Number(b.agent.primary) - Number(a.agent.primary) ||
      Number(b.agent.pinned) - Number(a.agent.pinned) ||
      activity(b) - activity(a) ||
      (a.agent.id < b.agent.id ? -1 : 1),
  );
  return {
    listed: rows.filter(({ agent }) => !agent.hidden && !agent.archived),
    hidden: rows.filter(({ agent }) => agent.hidden && !agent.archived),
    archived: rows.filter(({ agent }) => agent.archived),
  };
}

/**
 * The agent a new message starts on: the member's primary agent, which the host keeps on
 * an agent that is not archived; while the host has not said, the first agent in the list.
 */
export function primaryAgent(
  agents: Agent[],
  rows: Pick<ReturnType<typeof arrange>, "listed" | "hidden">,
): Agent | null {
  const chosen = agents.find((agent) => agent.primary && !agent.archived);
  return chosen ?? (rows.listed[0] ?? rows.hidden[0])?.agent ?? null;
}

/**
 * The rail's Agents mark, as a strip tile's: the agents `rows`' badges added up, so
 * the rail and the rows agree, and whether one is unread.
 */
export function agentsMark(rows: ListedAgent[]): {
  count: number;
  unread: boolean;
} {
  return {
    count: rows.reduce((sum, { status }) => sum + badgeOf(status), 0),
    unread: rows.some(({ agent }) => agent.unread > 0),
  };
}

/** A new agent's first colour: the one after the newest agent's, as the host gives one without. */
export function nextColor(agents: Agent[]): AgentColor {
  const newest = agents.reduce<Agent | null>(
    (last, agent) =>
      last === null || agent.createdAt > last.createdAt ? agent : last,
    null,
  );
  const colors = agentColor.options;
  const next = newest === null ? 0 : colors.indexOf(newest.color) + 1;
  return colors[next % colors.length] ?? "amber";
}

/**
 * A conversation that shows (the chat on its Messages tab, the thread in the pane), its running
 * turn, and the turn whose end the window last heard live (`RunnerState.endedLive`).
 */
export type Shown = {
  threadId: string;
  turnId: string | null;
  endedLive: string | null;
};

/** What the window last saw of the shown agent, to tell when it has read it. */
export type Seen = {
  agentId: string | null;
  /** The conversations that showed, with the turn each last heard end live. */
  shown: Shown[];
  /** A turn ended in view since the window last told the host it was read. */
  ended: boolean;
};

/**
 * What the window tells the host of the shown agent: `open` (`agent/open`) when the member shows an
 * unread agent, which reads its chat; `read` (`unread: false` alone) once a turn of its chat ends
 * live while the chat shows, whether the window saw it run or it arrived ended, as a routine's quote
 * does, and the host says it is unread. Only the chat counts (`shown` holds it alone): a thread's
 * turn ending beside it reads nothing of the chat. A turn that ended `silent` leaves
 * the agent as it was. An unread mark that came otherwise, such as Mark as unread here or in another
 * app, or with a reconnect's replay, which ends no turn live, stays until the member shows the
 * agent again.
 */
export function readNow(
  seen: Seen,
  agent: Pick<Agent, "id" | "unread" | "failed"> | null,
  shown: Shown[],
  silent = false,
): { seen: Seen; read: "open" | "read" | null } {
  if (agent?.id !== seen.agentId)
    return {
      seen: { agentId: agent?.id ?? null, shown, ended: false },
      read: (agent?.unread ?? 0) > 0 ? "open" : null,
    };
  // A turn ended live in view: its conversation showed before, and heard another end since.
  const endedInView = shown.some((now) => {
    const before = seen.shown.find(({ threadId }) => threadId === now.threadId);
    return (
      before !== undefined &&
      now.endedLive !== null &&
      now.endedLive !== before.endedLive
    );
  });
  const ended = seen.ended || (endedInView && !silent);
  const read = agent.unread > 0 && ended;
  return {
    seen: { agentId: agent.id, shown, ended: ended && !read },
    read: read ? "read" : null,
  };
}

/**
 * Whether the turn that ended last among the shown conversations' latest turns ended saying
 * nothing to the member, the one `readNow` hears end: silent, or stopped by the member, which the
 * host counts as no message either, so the window waits for no unread mark after it and a later
 * Mark as unread stays.
 */
export function endedSilently(latest: (Turn | undefined)[]): boolean {
  const ended = latest.flatMap((turn) =>
    turn === undefined || turn.status === "inProgress" ? [] : [turn],
  );
  const last = ended.reduce<(typeof ended)[number] | undefined>(
    (newest, turn) =>
      newest === undefined || turn.completedAt > newest.completedAt
        ? turn
        : newest,
    undefined,
  );
  return (
    last !== undefined &&
    ("silent" in last ||
      (last.status === "interrupted" && last.reason === "user_cancelled"))
  );
}

/** The time of day, hours unpadded (3:03 PM or 15:03), in the member's locale. */
export function clockOf(at: number, locale?: string): string {
  return new Date(at).toLocaleTimeString(locale, {
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * A time in a list, short, in the member's locale: the time of day today, hours unpadded
 * (3:03 PM or 15:03), Yesterday, the short weekday within the last six days, else the day and
 * short month, with the year when it is not this year's.
 */
export function timeOf(at: number, now: number, locale?: string): string {
  const date = new Date(at);
  const today = new Date(now);
  const startOfToday = new Date(today).setHours(0, 0, 0, 0);
  const startOfYesterday = new Date(startOfToday).setDate(today.getDate() - 1);
  if (at >= startOfToday) return clockOf(at, locale);
  if (at >= startOfYesterday) return t("time.yesterday");
  if (at >= new Date(startOfToday).setDate(today.getDate() - 6))
    return date.toLocaleDateString(locale, { weekday: "short" });
  return date.toLocaleDateString(locale, {
    day: "numeric",
    month: "short",
    ...(date.getFullYear() !== today.getFullYear() && { year: "numeric" }),
  });
}
