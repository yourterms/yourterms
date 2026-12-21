// Background work: the task's row in the transcript is a row of its run that opens to its output,
// and the Background work tab lists it with its output and Stop, as Claude Desktop's background
// tasks offer output and Stop.
import type { TaskItem } from "@yourterms/protocol";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { keepFocusedInView, useShowMoreFocus } from "../focus.ts";
import {
  BackgroundIcon,
  ChevronIcon,
  ErrorIcon,
  Spinner,
  StopTaskIcon,
} from "../icons.tsx";
import { secondaryButton, workLine } from "../look.ts";
import { clearOfToolbar } from "../Message.tsx";
import { type MessageKey, t } from "../messages.ts";
import { CopyButton } from "./CopyButton.tsx";
import { duration, taskState } from "./toolRows.ts";

/** What a task's row reads and stops on the host, for the conversation it is in. */
export type TaskWork = {
  /** The host is connected, so Stop and the output can reach it. */
  ready: boolean;
  /** The row's page shows, not covered by another tab, so an open output is read again. */
  shown: boolean;
  /** What a command printed so far; or why it could not be read. */
  output: (taskId: string) => Promise<{ text: string } | { error: MessageKey }>;
  /** Stops one task; resolves why not, or null. */
  onStop: (taskId: string) => Promise<MessageKey | null>;
};

/**
 * A background task's mark: its own icon in every state, breathing while it runs; its words say how
 * it ended, in grey, as a step's.
 */
export function TaskMark({ item }: { item: TaskItem }) {
  return (
    <span
      className={`flex-none ${item.status === "running" ? "text-fg-2 motion-safe:animate-breathe" : "text-fg-3"}`}
    >
      <BackgroundIcon />
    </span>
  );
}

/** Whether a stop can still reach it: it runs, or it was lost and its stop is not confirmed. */
const mayRun = (item: TaskItem) =>
  item.status === "running" || item.unconfirmedStop === true;

// How long it ran: until now while it runs, ticking each second, and to its end once it ended.
function Elapsed({ item }: { item: TaskItem }) {
  const [now, setNow] = useState(Date.now);
  const running = item.endedAt === null;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return (
    <span className="tabular-nums">
      {duration((item.endedAt ?? now) - item.startedAt)}
    </span>
  );
}

// A command or MCP server call the agent runs in the background, in the run of the call that
// started it (`inRun`, a quiet row like the run's others) and on the Background work tab: a button
// with its mark, its label and how it stands (with how long it ran, ticking while it runs), which
// opens its output in place, and on the tab Stop while it runs or, lost, may still run. A Stop
// that is refused or never answered says so under the row. `after` follows the row's actions,
// such as Show in chat on the tab.
export function TaskLine({
  item,
  work,
  after,
  inRun = false,
}: {
  item: TaskItem;
  work: TaskWork;
  after?: ReactNode;
  inRun?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const shownStopping = stopping && item.status === "running";
  async function stop() {
    setStopping(true);
    setError(null);
    const failed = await work.onStop(item.id);
    setError(failed);
    if (failed) setStopping(false);
  }
  return (
    <div className="grid gap-1">
      <div
        className={`flex min-w-0 items-center gap-x-2 ${after ? "" : clearOfToolbar}`}
      >
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className={
            inRun
              ? workLine
              : "control -ms-2 flex h-8 min-w-0 items-center gap-2 rounded-row px-2 text-start hover:bg-hover focus-visible:-outline-offset-2"
          }
        >
          {shownStopping ? <Spinner /> : <TaskMark item={item} />}
          <span
            className={`min-w-0 shrink truncate text-fg ${inRun ? "" : "font-medium"}`}
          >
            {item.title}
          </span>
          {shownStopping ? (
            <span className="flex-none text-fg-2">{t("task.stopping")}</span>
          ) : (
            <TaskState item={item} />
          )}
          <span
            className={`flex-none text-fg-3 transition-transform duration-150 ease-out ${open ? "rotate-90" : ""}`}
          >
            <ChevronIcon />
          </span>
        </button>
        {!inRun && mayRun(item) && !shownStopping && (
          <button
            type="button"
            aria-disabled={!work.ready}
            aria-label={t("task.stopNamed", { title: item.title })}
            title={work.ready ? undefined : t("host.notConnected")}
            onClick={() => work.ready && void stop()}
            className="control inline-flex h-8 flex-none items-center gap-2 rounded-lg px-3 font-semibold text-ui hover:bg-hover aria-disabled:text-fg-3 aria-disabled:hover:bg-transparent"
          >
            <StopTaskIcon />
            {t("task.stop")}
          </button>
        )}
        {after}
      </div>
      {error && (
        <p role="alert" className="text-error-fg text-small">
          {t("task.stopFailed")}: {t(error)}
        </p>
      )}
      {open && (
        <div className="ms-6 overflow-hidden rounded-xl border border-line-strong bg-card p-4">
          <TaskOutput item={item} work={work} />
        </div>
      )}
    </div>
  );
}

// How a task stands, with how long it ran while it runs, once it finished and once it failed; in a
// narrow row its words are cut before the time, which stays.
export function TaskState({ item }: { item: TaskItem }) {
  const timed =
    item.status === "running" ||
    item.status === "completed" ||
    item.status === "failed";
  return (
    <span className="flex min-w-0 shrink-[2] items-center text-fg-2 text-small">
      <span className="min-w-0 truncate">
        {t(taskState(item), { code: String(item.exitCode) })}
      </span>
      {timed && (
        <span className="flex-none whitespace-pre">
          <span aria-hidden="true"> · </span>
          <Elapsed item={item} />
        </span>
      )}
    </span>
  );
}

// A task's output, opened under its row: a box with Output and Copy output, and the command's log
// as its log holds it (a long one as its start and end), read as it opens and again every 2 seconds
// while it runs and its page shows (`shown`; under another tab it keeps what it read), following new
// output while the reader is within 48 px of its end. A
// call to a connected server has no log: its result goes to the agent, in the chat.
export function TaskOutput({ item, work }: { item: TaskItem; work: TaskWork }) {
  if (item.kind !== "command")
    return (
      <OutputBox text="">
        <p className="text-fg-2 text-small">{t("background.callResult")}</p>
      </OutputBox>
    );
  return <CommandOutput item={item} work={work} />;
}

function CommandOutput({ item, work }: { item: TaskItem; work: TaskWork }) {
  const [read, setRead] = useState<
    { text: string } | { error: MessageKey } | null
  >(null);
  const [attempt, setAttempt] = useState(0);
  const running = item.status === "running";
  const box = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);
  // `work` changes identity with every render, so only the inputs below count.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `work` is made anew each render; it reads on these inputs and each Try again (`attempt`)
  useEffect(() => {
    if (!work.ready || !work.shown) return;
    let current = true;
    const load = () =>
      void work.output(item.id).then((next) => current && setRead(next));
    load();
    const timer = running ? setInterval(load, 2000) : undefined;
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [item.id, running, work.ready, work.shown, attempt]);
  const text = read && "text" in read ? read.text : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: follows the output to its end each time its text changes
  useLayoutEffect(() => {
    const element = box.current;
    if (element && atEnd.current) element.scrollTop = element.scrollHeight;
  }, [text]);

  return (
    <OutputBox text={text}>
      {read === null ? (
        <p className="flex items-center gap-2 text-fg-2 text-small">
          <Spinner />
          {t("background.reading")}
        </p>
      ) : "error" in read ? (
        <Failed
          message={read.error}
          onRetry={() => {
            setRead(null);
            setAttempt((n) => n + 1);
          }}
          className="text-small"
        />
      ) : text === "" ? (
        <p className="text-fg-2 text-small">
          {t(running ? "tool.noOutputYet" : "tool.noOutput")}
        </p>
      ) : (
        <pre
          ref={box}
          onScroll={(event) => {
            const element = event.currentTarget;
            atEnd.current =
              element.scrollHeight - element.scrollTop - element.clientHeight <=
              48;
          }}
          className="max-h-[calc(12lh+2px)] select-text overflow-auto whitespace-pre-wrap font-mono text-small [overflow-wrap:anywhere]"
        >
          {text}
        </pre>
      )}
    </OutputBox>
  );
}

/** Keep the action in view when a failed read adds an explanation beside it. */
function ReadAction({
  message,
  children,
  className = "",
}: {
  message: MessageKey | null;
  children: ReactNode;
  className?: string;
}) {
  return (
    <p
      ref={message ? keepFocusedInView : undefined}
      role={message ? "alert" : undefined}
      className={`flex flex-wrap items-center gap-x-2 ${className}`}
    >
      {message && (
        <span className="inline-flex items-center gap-2 text-error-fg">
          <ErrorIcon />
          {t(message)}
        </span>
      )}
      {children}
    </p>
  );
}

function Failed({
  message,
  onRetry,
  className = "",
}: {
  message: MessageKey;
  onRetry: () => void;
  className?: string;
}) {
  return (
    <ReadAction message={message} className={className}>
      <button type="button" onClick={onRetry} className="link">
        {t("runner.tryAgain")}
      </button>
    </ReadAction>
  );
}

/** The output's box, with Output and, once there is some, Copy output. */
function OutputBox({ text, children }: { text: string; children: ReactNode }) {
  return (
    <div className="grid gap-1">
      <div className="flex h-8 items-center gap-2">
        <h3 className="flex-1 font-semibold text-fg-2 text-small">
          {t("background.output")}
        </h3>
        {text !== "" && (
          <CopyButton label={t("tool.copyOutput")} text={text} side="left" />
        )}
      </div>
      {children}
    </div>
  );
}

type ListedTask = { turnId: string; item: TaskItem };
/** The tasks a Background work tab shows, newest first, and the cursor for older ended ones. */
export type TaskPage = { tasks: ListedTask[]; next: string | null };

/** What the Background work tab reads and stops on the host for the open chat. */
export type BackgroundWork = {
  /**
   * A page of the chat's background tasks, newest first, each with the turn that started it: with
   * `after` null every running one and the newest ended, else the ended ones before the task
   * `after`; or why they could not be read.
   */
  list: (after: string | null) => Promise<TaskPage | { error: MessageKey }>;
  /** What a command printed so far; or why it could not be read. */
  output: (taskId: string) => Promise<{ text: string } | { error: MessageKey }>;
  /** Stops one task, or every running one with null (Stop all); resolves why not, or null. */
  stop: (taskId: string | null) => Promise<MessageKey | null>;
};

// The Background work tab, after Claude Code Desktop's background tasks: a
// page of the chat's work, Running then Finished, newest first, each a task's row as in the
// transcript with Show in chat, which shows Messages at the message that started it; Stop all in
// its heading row while any runs or may still run. It reads the list as it opens and again whenever
// the chat's live work changes (`revision`), and Show more under Finished reads the older ended work
// a page at a time, as the Threads tab does.
export function BackgroundPage({
  running,
  ready,
  revision,
  work,
  onShow,
}: {
  /** How many tasks run now, from the chat's live work: in the heading row, and for Stop all. */
  running: number;
  ready: boolean;
  revision: string;
  work: BackgroundWork;
  /** Show in chat: the task `itemId` in the turn `turnId`. */
  onShow: (turnId: string, itemId: string) => void;
}) {
  const { tasks, list, next, retry, more, moreState } = useTaskPages(
    work,
    ready,
    revision,
  );
  const rows = useRef<HTMLUListElement>(null);
  const moreFocus = useShowMoreFocus(rows);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<MessageKey | null>(null);
  const stoppable = running > 0 || list.some(({ item }) => mayRun(item));
  const taskWork: TaskWork = {
    ready,
    shown: true,
    output: work.output,
    onStop: (taskId) => work.stop(taskId),
  };
  const groups = [
    {
      label: "background.running" as const,
      tasks: list.filter(({ item }) => item.status === "running"),
    },
    {
      label: "background.finished" as const,
      tasks: list.filter(({ item }) => item.status !== "running"),
    },
  ].filter((group) => group.tasks.length > 0);

  return (
    <section
      aria-label={t("background.title")}
      className="h-full overflow-y-auto"
    >
      <div className="reading-column grid gap-3 pb-6">
        <div className="flex h-12 items-center gap-2">
          <h2 className="title">{t("background.title")}</h2>
          {running > 0 && <Count n={running} />}
          {stoppable && (
            <button
              type="button"
              aria-disabled={!ready || stopping}
              onClick={async () => {
                if (!ready || stopping) return;
                setStopping(true);
                setStopError(await work.stop(null));
                setStopping(false);
              }}
              className={`${secondaryButton} ms-auto`}
            >
              {stopping ? <Spinner /> : <StopTaskIcon />}
              {t("tasks.stopAll")}
            </button>
          )}
        </div>
        {stopError && (
          <p role="alert" className="text-error-fg text-small">
            {t("task.stopFailed")}: {t(stopError)}
          </p>
        )}
        {tasks === null ? (
          <p className="flex items-center gap-2 text-fg-2">
            <Spinner />
            {t("background.loading")}
          </p>
        ) : "error" in tasks ? (
          <Failed message="background.loadFailed" onRetry={retry} />
        ) : list.length === 0 ? (
          <p className="text-fg-2">{t("background.empty")}</p>
        ) : (
          // One list with its headings as items, so a task that finishes moves within it and its
          // open output stays open (code review).
          <ul ref={rows} tabIndex={-1} className="grid gap-1">
            {groups.flatMap((group) => [
              <li key={group.label} className="pt-2 first:pt-0">
                <h3 className="font-semibold text-fg-2 text-small">
                  {t(group.label)}
                </h3>
              </li>,
              ...group.tasks.map(({ turnId, item }) => (
                <li key={item.id}>
                  <TaskLine
                    item={item}
                    work={taskWork}
                    after={
                      <button
                        type="button"
                        onClick={() => onShow(turnId, item.id)}
                        className="link ms-auto h-8 flex-none"
                      >
                        {t("background.showInChat")}
                      </button>
                    }
                  />
                </li>
              )),
            ])}
          </ul>
        )}
        {next !== null && (
          <ReadAction
            message={moreState === "failed" ? "background.loadFailed" : null}
          >
            <button
              key={next}
              {...moreFocus}
              type="button"
              aria-disabled={moreState === "loading"}
              onClick={() => void more(next)}
              className="link h-8"
            >
              {t(
                moreState === "failed" ? "runner.tryAgain" : "background.more",
              )}
            </button>
          </ReadAction>
        )}
      </div>
    </section>
  );
}

/**
 * The Background work tab's tasks: the first page, read as the tab opens and again whenever the
 * chat's live work changes (`revision`) or after Try again, and the older pages `more` reads.
 */
function useTaskPages(work: BackgroundWork, ready: boolean, revision: string) {
  const [tasks, setTasks] = useState<TaskPage | { error: MessageKey } | null>(
    null,
  );
  const [attempt, setAttempt] = useState(0);
  const [moreState, setMoreState] = useState<"loading" | "failed" | null>(null);
  // An older page that fails leaves the list and its cursor in place for Try again.
  const apply =
    (merge: (shown: TaskPage, page: TaskPage) => TaskPage) =>
    (read: TaskPage | { error: MessageKey }) =>
      setTasks((shown) =>
        "error" in read || shown === null || "error" in shown
          ? read
          : merge(shown, read),
      );
  // biome-ignore lint/correctness/useExhaustiveDependencies: `work` and `apply` are made anew each render for one thread, as the page is keyed by it; it reads as the host is ready, on each change of the live tasks (`revision`) and each Try again (`attempt`)
  useEffect(() => {
    if (!ready) return;
    let current = true;
    void work.list(null).then((read) => current && apply(withFirstPage)(read));
    return () => {
      current = false;
    };
  }, [ready, revision, attempt]);
  const shown = tasks !== null && "tasks" in tasks ? tasks : null;
  return {
    tasks,
    list: shown?.tasks ?? [],
    next: shown?.next ?? null,
    retry() {
      setTasks(null);
      setAttempt((n) => n + 1);
    },
    moreState,
    async more(after: string) {
      if (moreState === "loading") return;
      setMoreState("loading");
      const page = await work.list(after);
      if ("error" in page) return setMoreState("failed");
      apply(withOlderPage)(page);
      setMoreState(null);
    },
  };
}

/**
 * The tasks shown once the first page is read again: that page, then those shown before that it
 * no longer holds, which ended earlier than all of it, so the older pages already read keep their
 * place and their cursor, and a task that dropped off the first page stays. A running task the
 * page no longer holds has ended beyond it (the first page holds every running one), and only an
 * older page has its finished row, so the tab starts again from the first page.
 */
export function withFirstPage(shown: TaskPage, first: TaskPage): TaskPage {
  const ids = new Set(first.tasks.map(({ item }) => item.id));
  const left = shown.tasks.filter(({ item }) => !ids.has(item.id));
  if (left.some(({ item }) => item.status === "running")) return first;
  return { tasks: [...first.tasks, ...left], next: shown.next };
}

/**
 * The tasks shown with an older page after them, and its cursor: a task the page holds takes the
 * page's copy, newer than the one shown, in the page's place.
 */
export function withOlderPage(shown: TaskPage, older: TaskPage): TaskPage {
  const ids = new Set(older.tasks.map(({ item }) => item.id));
  return {
    tasks: [
      ...shown.tasks.filter(({ item }) => !ids.has(item.id)),
      ...older.tasks,
    ],
    next: older.next,
  };
}

/** A count in a pill: 18 px, on surface 2, as on the Background work tab. */
export function Count({ n }: { n: number }) {
  return (
    <span className="inline-grid h-4.5 min-w-4.5 place-items-center rounded-full bg-surface-2 px-1 font-semibold text-fg-2 text-small tabular-nums">
      {n}
    </span>
  );
}
